import * as bunSqlite from "bun:sqlite";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { askKindSpec } from "./ask-kinds.ts";
import { BlockerCheck } from "./blocker-check.ts";
import { blockerRoute } from "./blocker-route.ts";
import {
  CRITERION_KINDS,
  describeCriteriaError,
  readCriteria,
  type StoredCriteria,
} from "./card-criteria.ts";
import {
  type CardKeyWorld,
  migrateCardKeys,
  resetFolds,
  resolveUnresolvedKeys,
  worldOf,
} from "./card-keys.ts";
import {
  bareIdCompat,
  type NamespaceConfig,
  namespaceOf,
  projectTeams,
  teamsOf,
} from "./card-namespaces.ts";
import {
  CardStage,
  type ObservedStage,
  observedOfLooseName,
  STAGE_LABEL,
  stageOfEventState,
  stageOfLooseName,
} from "./card-stage.ts";
import {
  backfillCardState,
  CARD_STATE_SQL,
  type CardStateRow,
  onCardText,
  onSpecDecision,
  onSpecVerdict,
  readCardState,
  specPassedRow,
} from "./card-state.ts";
import type { Clock } from "./clock.ts";
import { EVENT_KIND, fastEventRow } from "./event-row.parser.ts";
import type { FoldDef } from "./fold-state.parser.ts";
import { endedCardsFold } from "./folds/ended-cards.ts";
import { escalationsFold } from "./folds/escalations.ts";
import { CardId, LinearId, trackerIdOf } from "./ids.ts";
import type { Logger } from "./log.ts";
import { MessageKind, StoredMessageKind } from "./message-kinds.ts";
import { handlerOf, isOwnerClass, isSessionKind, KIND_ROUTE } from "./message-routes.ts";
import { assertNever, err, ok, type Result } from "./result.ts";
import { mayActAs, mayAnswerBlocker } from "./role-rank.ts";
import { inScope, type Owns, type ScopeItem, ScopeItemJson } from "./scope.ts";
import {
  checkPlace,
  columnsOf,
  FILL_PLACE_SQL,
  moveAllowed,
  type Place,
  placeOfColumns,
  SessionLevel,
  SessionSubstate,
} from "./session-state.ts";
import { leadHolder, standInAddresses } from "./stand-in.ts";
import { EVENT_FOLDS_SQL, runFold } from "./store-folds.ts";
import { logStoreOpen } from "./store-open-log.ts";
import { timeMethods } from "./store-timing.ts";
import { VERSION } from "./version.ts";
import { isStopCondition, waitStopData } from "./wait-declaration.ts";
import { parseStopCondition, stopConditionField } from "./wait-until.ts";
import { messageKind, wakeCause } from "./wake-cause.ts";

/**
 * Forward-only, numbered migrations. A released migration is never edited or removed;
 * a change is always a new, higher number. PRAGMA user_version holds the applied number.
 */
type Migration = {
  readonly version: number;
  readonly sql: string;
  /** Runs after `sql`, with the time of the migration, for a change that needs the clock. */
  readonly after?: (db: Database, now: number, ctx?: MigrationCtx) => void;
  /**
   * Indexes created after the migration commits, each in its own transaction, so a peer's
   * write waits for one index at a time. Any that is missing is created at the next open.
   */
  readonly indexes?: readonly { readonly name: string; readonly sql: string }[];
};

/** What a migration may need beyond the database: the config's view of the card namespaces. */
type MigrationCtx = { readonly world: CardKeyWorld | undefined };

function migrationCtx(hooks: StoreOpenHooks): MigrationCtx {
  return { world: hooks.cardKeyWorld };
}

/**
 * The SQL of migration 145: the table of the old purview. Nothing reads or writes it now. It stays
 * so that an older build still opens the file.
 */
const PURVIEW_SQL = `CREATE TABLE IF NOT EXISTS purview (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  entered_by TEXT NOT NULL CHECK (entered_by IN ('created', 'adopted')),
  added_by TEXT NOT NULL,
  at INTEGER NOT NULL,
  left_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS purview_key ON purview (key);`;

/** The `owns` of each project of the config, by the connection the project uses. */
function scopeRulesOf(config: StoreConfig | undefined): ReadonlyMap<string, readonly Owns[]> {
  const rules = new Map<string, Owns[]>();
  for (const project of Object.values(config?.projects ?? {})) {
    if (project.connection === undefined || project.owns === undefined) continue;
    rules.set(project.connection, [...(rules.get(project.connection) ?? []), project.owns]);
  }
  return rules;
}

/** The namespace of each connection of the config; a connection with none is left out. */
function namespacesOfConnections(config: StoreConfig | undefined): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const name of Object.keys(config?.connections ?? {})) {
    const ns = namespaceOf(config ?? {}, name);
    if (ns !== undefined) out.set(name, ns);
  }
  return out;
}

/**
 * The keys of the user's own tracker ids: the team keys of the Linear connections and the
 * `teams` of the projects. With none configured, no token is an id.
 */
function idKeysOf(config: StoreConfig | undefined): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const c of Object.values(config?.connections ?? {})) for (const k of teamsOf(c)) keys.add(k);
  for (const name of Object.keys(config?.projects ?? {}))
    for (const k of projectTeams(config ?? {}, name)) keys.add(k);
  return keys;
}

/** Adds a nullable column unless the table has it: a second run of the migration changes nothing. */
function addColumnIfMissing(db: Database, table: string, column: string, type: string): void {
  const held = z
    .array(z.object({ name: z.string() }))
    .parse(db.query(`PRAGMA table_info(${table})`).all());
  if (!held.some((c) => c.name === column))
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

/** The tools every VM needs, seeded into the needs table as `machines: all` rows (migration 99). */
export const SEEDED_TOOLS: readonly string[] = [
  "git",
  "gh",
  "claude",
  "codex",
  "shellcheck",
  "gitleaks",
];

/** A partial index of the events of one kind by the JSON fields `fields`. */
const eventFieldIndex = (name: string, fields: readonly string[]) => ({
  name,
  sql: `CREATE INDEX IF NOT EXISTS ${name} ON events (kind, ${fields
    .map((f) => `json_extract(data, '$.${f}')`)
    .join(", ")}) WHERE json_valid(data)`,
});

/** The columns of a review row that hold the call of the reviewer that answered. */
const REVIEW_CALL_COLUMNS: readonly string[] = [
  "review_tool TEXT",
  "review_model TEXT",
  "review_model_version TEXT",
  "review_input_tokens INTEGER",
  "review_output_tokens INTEGER",
];

/** The SQL of migration 137: the landed card state and its post-merge verification task. */
const LANDING_STATE_SQL = `CREATE TABLE IF NOT EXISTS landing_state (
  card_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  substate TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  updated_at INTEGER NOT NULL,
  CHECK (
    (state = 'verifying' AND substate IN ('landed', 'post-merge-verify'))
    OR (state = 'done' AND substate = 'verified')
  )
) STRICT;
CREATE TABLE IF NOT EXISTS task (
  task_id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind = 'post-merge-verify'),
  state TEXT NOT NULL CHECK (state IN ('open', 'running', 'closed', 'void')),
  commit_sha TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  claimer TEXT,
  session_id TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  outcome TEXT
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS task_one_live ON task (card_id) WHERE state IN ('open', 'running');`;

/** The SQL of migration 138: the card's own stage and its tracker row. */
const CARD_STAGE_SQL = `CREATE TABLE IF NOT EXISTS card_stage (
  card TEXT PRIMARY KEY,
  stage TEXT NOT NULL CHECK (stage IN ('todo', 'in_progress', 'in_review', 'done', 'canceled')),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  set_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS card_tracker (
  card TEXT PRIMARY KEY,
  written_stage TEXT,
  observed_stage TEXT,
  observed_at INTEGER,
  drift INTEGER NOT NULL DEFAULT 0 CHECK (drift >= 0),
  drift_since INTEGER
) STRICT;`;

/**
 * Fills `card_stage` and `card_tracker` once. A card with `card.moved` events takes the stage of
 * the newest one (the highest id); a card with none takes its cached tracker state, `todo` when
 * the name is not one of the four. The tracker row starts with the cached stage as both the
 * stage devd wrote and the one it observed.
 */
function backfillCardStage(db: Database, ctx: MigrationCtx | undefined): void {
  const moved = newestStages(db);
  const cachedBy = cachedStages(db, ctx);
  const insertStage = db.query(
    "INSERT OR IGNORE INTO card_stage (card, stage, seq, set_at) VALUES ($card, $stage, 1, $at)",
  );
  const insertTracker = db.query(
    `INSERT OR IGNORE INTO card_tracker (card, written_stage, observed_stage, observed_at, drift)
     VALUES ($card, $written, $observed, $observed_at, 0)`,
  );
  for (const card of new Set([...moved.keys(), ...cachedBy.keys()])) {
    const m = moved.get(card);
    const c = cachedBy.get(card);
    // A card moved under its bare id and cached under its key is one card.
    if (m === undefined && moved.has(card.slice(card.indexOf("_") + 1))) continue;
    const stage = m?.stage ?? c?.stage ?? "todo";
    insertStage.run({ card, stage, at: m?.at ?? c?.at ?? 0 });
    // A card the cache showed in the backlog was sent there: `todo` is its stored stage.
    insertTracker.run({
      card,
      written: c?.observed === "backlog" ? "backlog" : (c?.stage ?? stage),
      observed: c?.observed ?? null,
      observed_at: c?.at ?? null,
    });
  }
}

/** The stage of the newest `card.moved` event (the highest id) of each card, with its time. */
function newestStages(db: Database): Map<string, { stage: CardStage; at: number }> {
  const moved = new Map<string, { stage: CardStage; at: number }>();
  const events = db
    .query<{ at: number; data: string }, []>(
      "SELECT at, data FROM events WHERE kind = 'card.moved' AND json_valid(data) ORDER BY id",
    )
    .all();
  const shape = z.looseObject({ card: z.string().optional(), state: z.unknown() });
  for (const e of events) {
    const data = shape.safeParse(JSON.parse(e.data));
    const stage = data.success ? stageOfEventState(data.data.state) : null;
    if (data.success && data.data.card !== undefined && stage !== null)
      moved.set(data.data.card, { stage, at: e.at });
  }
  return moved;
}

/** The stage that each cached tracker row's state name shows, by card key (bare id without one). */
function cachedStages(
  db: Database,
  ctx: MigrationCtx | undefined,
): Map<string, { stage: CardStage; observed: ObservedStage; at: number }> {
  const rows = db
    .query<{ connection: string; linear_id: string; state_name: string; refreshed_at: number }, []>(
      "SELECT connection, linear_id, state_name, refreshed_at FROM tracker_cards",
    )
    .all();
  const out = new Map<string, { stage: CardStage; observed: ObservedStage; at: number }>();
  for (const c of rows) {
    const ns = ctx?.world?.connectionNamespace.get(c.connection);
    const key = ns === undefined ? c.linear_id : `${ns}_${c.linear_id}`;
    out.set(key, {
      stage: stageOfLooseName(c.state_name),
      observed: observedOfLooseName(c.state_name),
      at: c.refreshed_at,
    });
  }
  return out;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `CREATE TABLE cards (
      card_id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      card_class TEXT,
      spawn_time INTEGER,
      merge_time INTEGER,
      wall_time_ms INTEGER,
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER
    ) STRICT;`,
  },
  {
    version: 2,
    sql: `CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      data TEXT NOT NULL
    ) STRICT;`,
  },
  {
    version: 3,
    sql: `CREATE TABLE tracker_cards (
      connection TEXT NOT NULL,
      linear_id TEXT NOT NULL,
      title TEXT NOT NULL,
      state_id TEXT NOT NULL,
      state_name TEXT NOT NULL,
      url TEXT NOT NULL,
      refreshed_at INTEGER NOT NULL,
      PRIMARY KEY (connection, linear_id)
    ) STRICT;`,
  },
  {
    version: 4,
    sql: `CREATE TABLE verifications (
      card_id TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      tree_id TEXT NOT NULL,
      passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
      verified_at INTEGER NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (card_id, base_commit, tree_id)
    ) STRICT;`,
  },
  {
    version: 5,
    sql: `CREATE TABLE review_verdicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      head_tree TEXT NOT NULL,
      round INTEGER NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('PASS', 'FAIL')),
      findings TEXT NOT NULL,
      at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX review_verdicts_by_key ON review_verdicts (card_id, base_commit, head_tree);
    CREATE TABLE review_budgets (
      card_id TEXT PRIMARY KEY,
      no_verdict_attempts INTEGER NOT NULL DEFAULT 0,
      cap_raised_at INTEGER
    ) STRICT;`,
  },
  {
    version: 6,
    sql: `CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('em', 'tl', 'engineer')),
      card_id TEXT,
      project TEXT,
      machine TEXT NOT NULL,
      runtime TEXT NOT NULL,
      handle TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX sessions_running_name ON sessions (name) WHERE status = 'running';`,
  },
  {
    version: 7,
    sql: `ALTER TABLE review_verdicts
      ADD COLUMN rebase_review INTEGER NOT NULL DEFAULT 0 CHECK (rebase_review IN (0, 1));
    ALTER TABLE review_budgets ADD COLUMN rebased_at INTEGER;
    CREATE TABLE ship_landings (
      card_id TEXT PRIMARY KEY,
      commit_sha TEXT NOT NULL,
      at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    // SQLite cannot add a CHECK to a column, so the table is rebuilt; every row is kept.
    version: 8,
    sql: `CREATE TABLE sessions_v8 (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('em', 'tl', 'engineer')),
      card_id TEXT,
      project TEXT,
      machine TEXT NOT NULL,
      runtime TEXT NOT NULL,
      handle TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'waiting-in-hook', 'gone')),
      started_at INTEGER NOT NULL,
      resumed_at INTEGER,
      final_usage_at INTEGER,
      exit_reason TEXT CHECK (exit_reason IN ('done', 'stop', 'wall-time')),
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER,
      CHECK (exit_reason IS NULL OR status = 'gone')
    ) STRICT;
    INSERT INTO sessions_v8 (rowid, session_id, name, role, card_id, project, machine, runtime,
      handle, cwd, status, started_at)
      SELECT rowid, session_id, name, role, card_id, project, machine, runtime, handle, cwd,
        status, started_at
      FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v8 RENAME TO sessions;
    CREATE UNIQUE INDEX sessions_live_name ON sessions (name) WHERE status <> 'gone';`,
  },
  {
    version: 9,
    sql: `CREATE TABLE worktrees (
      card_id TEXT NOT NULL,
      machine TEXT NOT NULL,
      path TEXT NOT NULL,
      branch TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, machine)
    ) STRICT;
    CREATE TABLE handoffs (
      handoff_id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      form TEXT NOT NULL CHECK (form IN ('done', 'blocked')),
      event_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    ) STRICT;`,
  },
  {
    version: 10,
    // AUTOINCREMENT, so an id is never reused. The partial unique index makes the first
    // answer to a question win in the schema too.
    sql: `CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('tell', 'ask', 'answer')),
      from_addr TEXT NOT NULL,
      to_addr TEXT NOT NULL,
      text TEXT NOT NULL,
      in_reply_to INTEGER REFERENCES messages (id),
      created_at INTEGER NOT NULL,
      acked_at INTEGER,
      CHECK ((kind = 'answer') = (in_reply_to IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX messages_one_answer ON messages (in_reply_to) WHERE kind = 'answer';
    CREATE INDEX messages_to ON messages (to_addr, acked_at);`,
  },
  {
    version: 11,
    // How many times in a row the Stop hook has blocked a session to deliver messages.
    sql: `ALTER TABLE sessions ADD COLUMN blocks_in_row INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 12,
    // When a live session's turn ended with no waiting hook (null: not idle), and how
    // many times devd resumed it without being asked.
    sql: `ALTER TABLE sessions ADD COLUMN idle_since INTEGER;
          ALTER TABLE sessions ADD COLUMN auto_resumes INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 13,
    // The card text `devd spawn` read from the tracker. A session holds no tracker key,
    // so `devd review` and `devd ship` read the goal from here when run inside one.
    sql: `CREATE TABLE card_texts (
      card_id TEXT NOT NULL,
      connection TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      saved_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, connection)
    ) STRICT;`,
  },
  {
    version: 14,
    // A PASS verdict carried over a clean rebase: the tree of the key it came from.
    // Null for a verdict a review gave. A carried row is not a review round.
    sql: `ALTER TABLE review_verdicts ADD COLUMN carried_from_tree TEXT;`,
  },
  {
    version: 15,
    // The post-merge verdict of `devd pmv` per card and landed commit; `criteria` is the
    // JSON of the per-criterion results. A later call for the same pair replaces the row.
    sql: `CREATE TABLE pmv_verdicts (
      card_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('PASS','FAIL')),
      criteria TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (card_id, commit_sha)
    ) STRICT;`,
  },
  {
    version: 16,
    // A step a session deferred, kept per connection. `filed` and `filed_card` are set
    // only when a follow-up becomes a tracker card.
    sql: `CREATE TABLE followups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      connection TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open','filed','dropped')),
      filed_card TEXT,
      drop_reason TEXT,
      added_at INTEGER NOT NULL,
      closed_at INTEGER
    ) STRICT;`,
  },
  {
    version: 17,
    // The SHA-256 of the message devd gave a session (its first message at spawn or
    // resume) that the UserPromptSubmit hook has not yet seen. Keyed by session name:
    // the runtime makes the session id inside `start`, after the message is sent.
    sql: `CREATE TABLE first_prompts (
      name TEXT PRIMARY KEY,
      sha TEXT NOT NULL
    ) STRICT;`,
  },
  {
    version: 18,
    // `devd poll`: the ready cards it told a tech lead about, and the open outage of a
    // project (one owner message per outage, until a poll reads the project again).
    sql: `CREATE TABLE ready_tells (
      project TEXT NOT NULL,
      card_id TEXT NOT NULL,
      message_id INTEGER NOT NULL REFERENCES messages (id),
      told_at INTEGER NOT NULL,
      PRIMARY KEY (project, card_id)
    ) STRICT;
    CREATE TABLE poll_outages (
      project TEXT PRIMARY KEY,
      message_id INTEGER NOT NULL REFERENCES messages (id),
      since INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 19,
    // A follow-up gains a `filing` state: one caller holds a claim token and a start time
    // while it files the row as a card. SQLite cannot change a CHECK, so the table is
    // rebuilt; rows and ids are kept, and the AUTOINCREMENT high-water mark is carried over.
    sql: `CREATE TABLE followups_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      connection TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open','filing','filed','dropped')),
      filed_card TEXT,
      drop_reason TEXT,
      added_at INTEGER NOT NULL,
      closed_at INTEGER,
      claim_token TEXT,
      filing_started_at INTEGER,
      CHECK (
        (status = 'filing' AND claim_token IS NOT NULL AND filing_started_at IS NOT NULL)
        OR (status <> 'filing' AND claim_token IS NULL AND filing_started_at IS NULL)
      )
    ) STRICT;
    INSERT INTO followups_new
      (id, card_id, connection, text, status, filed_card, drop_reason, added_at, closed_at)
      SELECT id, card_id, connection, text, status, filed_card, drop_reason, added_at, closed_at
      FROM followups;
    DELETE FROM sqlite_sequence WHERE name = 'followups_new';
    INSERT INTO sqlite_sequence (name, seq)
      SELECT 'followups_new', seq FROM sqlite_sequence WHERE name = 'followups';
    DROP TABLE followups;
    ALTER TABLE followups_new RENAME TO followups;`,
  },
  {
    version: 20,
    // `devd poll`: the open follow-ups it told the tech lead about, and when the owner was
    // told that one stayed open. No foreign key to `followups`: migration 19 rebuilt it.
    sql: `CREATE TABLE followup_tells (
      followup_id INTEGER PRIMARY KEY,
      message_id INTEGER NOT NULL REFERENCES messages (id),
      told_at INTEGER NOT NULL,
      owner_message_id INTEGER REFERENCES messages (id),
      owner_told_at INTEGER
    ) STRICT;`,
  },
  {
    version: 21,
    // The power state devd last recorded for a machine hosted by a provider. No row means
    // no record.
    sql: `CREATE TABLE machine_power (
      machine TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('running','stopping','stopped')),
      changed_at INTEGER NOT NULL,
      idle_polls INTEGER NOT NULL DEFAULT 0 CHECK (idle_polls >= 0)
    ) STRICT;`,
  },
  {
    version: 22,
    // `devd poll`: the Engineers it told the tech lead about as idle with no verify running.
    // The row is the memory: it is deleted when the session is active again.
    sql: `CREATE TABLE stall_tells (
      session_id TEXT PRIMARY KEY,
      message_id INTEGER NOT NULL REFERENCES messages (id),
      told_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 23,
    // `devd poll` wakes of a quiet live TL or EM. wake_log is the rate limit: one row per wake.
    // message_wakes holds, per message, the time of the first wake that delivered it (the
    // anchor of the unread-message tell) and the time that tell was sent. wake_caps marks a
    // session at the hourly cap, from when it was told to the ack that lifts it.
    sql: `CREATE TABLE wake_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      woken_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX wake_log_session ON wake_log (session_id, woken_at);
    CREATE TABLE message_wakes (
      message_id INTEGER PRIMARY KEY REFERENCES messages (id),
      session_id TEXT NOT NULL,
      woken_at INTEGER NOT NULL,
      told_at INTEGER
    ) STRICT;
    CREATE TABLE wake_caps (
      session_id TEXT PRIMARY KEY,
      capped_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 24,
    // `devd poll` pane check: what it last did for a session (the pane it read and when it
    // reported), and how many model calls it made each UTC day.
    sql: `CREATE TABLE pane_checks (
      session_id TEXT PRIMARY KEY,
      pane_hash TEXT NOT NULL,
      reported_at INTEGER
    ) STRICT;
    CREATE TABLE pane_check_calls (
      day TEXT PRIMARY KEY,
      calls INTEGER NOT NULL CHECK (calls >= 0)
    ) STRICT;`,
  },
  {
    version: 25,
    // A session can end with reason `blocked`: `devd stuck`. SQLite cannot change a
    // CHECK, so the table is rebuilt; every row, its rowid and its index are kept.
    sql: `CREATE TABLE sessions_v25 (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('em', 'tl', 'engineer')),
      card_id TEXT,
      project TEXT,
      machine TEXT NOT NULL,
      runtime TEXT NOT NULL,
      handle TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'waiting-in-hook', 'gone')),
      started_at INTEGER NOT NULL,
      resumed_at INTEGER,
      final_usage_at INTEGER,
      exit_reason TEXT CHECK (exit_reason IN ('done', 'stop', 'wall-time', 'blocked')),
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER,
      blocks_in_row INTEGER NOT NULL DEFAULT 0,
      idle_since INTEGER,
      auto_resumes INTEGER NOT NULL DEFAULT 0,
      CHECK (exit_reason IS NULL OR status = 'gone')
    ) STRICT;
    INSERT INTO sessions_v25 (rowid, session_id, name, role, card_id, project, machine, runtime,
      handle, cwd, status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
      cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
      auto_resumes)
      SELECT rowid, session_id, name, role, card_id, project, machine, runtime, handle, cwd,
        status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
        cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
        auto_resumes
      FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v25 RENAME TO sessions;
    CREATE UNIQUE INDEX sessions_live_name ON sessions (name) WHERE status <> 'gone';`,
  },
  {
    version: 26,
    // A machine recorded `stopping` belongs to the stopper that wrote the record: its token,
    // the end of its lease, and when its stop call ended without effect. A spawn
    // that has chosen a machine, and has not yet written its row, holds an intent on it.
    sql: `CREATE TABLE machine_stops (
      machine TEXT PRIMARY KEY,
      stopper TEXT NOT NULL,
      lease_until INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT;
    CREATE TABLE spawn_intents (
      id TEXT PRIMARY KEY,
      machine TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX spawn_intents_machine ON spawn_intents (machine);`,
  },
  {
    version: 27,
    // Fix rounds a person added with `devd review raise-cap`, on top of the poll's one.
    sql: "ALTER TABLE review_budgets ADD COLUMN cap_extra INTEGER NOT NULL DEFAULT 0",
  },
  {
    version: 28,
    // Rebase-review rounds a person added with `devd review raise-cap`, and the rounds the
    // latest raise added, so the one statement of a raise can return them.
    sql: `ALTER TABLE review_budgets ADD COLUMN rebase_cap_extra INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE review_budgets ADD COLUMN last_cap_applied INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 29,
    // One row per worker outcome: the unique outcome id makes a repeated `devd done` safe.
    sql: `CREATE TABLE outcomes (
      outcome_id TEXT PRIMARY KEY,
      event_id INTEGER NOT NULL,
      content TEXT NOT NULL
    ) STRICT;`,
  },
  {
    version: 30,
    // The token buckets of a session's last read: one row per bucket, replaced as a whole.
    sql: `CREATE TABLE session_buckets (
      session_id TEXT NOT NULL,
      bucket TEXT NOT NULL,
      turns INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      PRIMARY KEY (session_id, bucket)
    ) STRICT;`,
  },
  {
    version: 31,
    // One waiver per card and finding id, recorded by the lead or the owner.
    sql: `CREATE TABLE finding_waivers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      finding_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      by TEXT NOT NULL,
      session_id TEXT,
      at INTEGER NOT NULL,
      UNIQUE (card_id, finding_id)
    ) STRICT;`,
  },
  {
    version: 32,
    // The Engineer's answer to a review finding: fixed, decided by the card, or disputed.
    sql: `CREATE TABLE finding_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      finding_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('fixed','decided-by','disputed')),
      ref TEXT,
      reason TEXT,
      after_row INTEGER NOT NULL,
      at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX finding_replies_card ON finding_replies (card_id);`,
  },
  {
    version: 33,
    // A worker's `devd followup add` carries a request id, so a retry after a lost reply
    // finds the row it already added. Rows made on HQ itself have none.
    sql: `ALTER TABLE followups ADD COLUMN request_id TEXT;
    CREATE UNIQUE INDEX followups_request_id ON followups (request_id)
      WHERE request_id IS NOT NULL;`,
  },
  {
    version: 34,
    // 1 on a `pmv.waived` event whose follow-up cleanup on HQ has not finished, so a retry
    // of the waive resumes it. Every earlier row counts as finished.
    sql: "ALTER TABLE events ADD COLUMN cleanup_pending INTEGER NOT NULL DEFAULT 0",
  },
  {
    version: 35,
    sql: `CREATE TABLE spec_reviews (
      card_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      verdict TEXT NOT NULL CHECK (verdict IN ('PASS','FAIL','NONE')),
      reply TEXT NOT NULL,
      draft_sha256 TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (card_id, round)
    ) STRICT;`,
  },
  {
    version: 36,
    // A session can have a fourth role, the one the CHECK adds. SQLite cannot change a CHECK,
    // so the table is rebuilt; every row, its rowid and its index are kept.
    sql: `CREATE TABLE sessions_v36 (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('em', 'tl', 'engineer', 'groomer')),
      card_id TEXT,
      project TEXT,
      machine TEXT NOT NULL,
      runtime TEXT NOT NULL,
      handle TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'waiting-in-hook', 'gone')),
      started_at INTEGER NOT NULL,
      resumed_at INTEGER,
      final_usage_at INTEGER,
      exit_reason TEXT CHECK (exit_reason IN ('done', 'stop', 'wall-time', 'blocked')),
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER,
      blocks_in_row INTEGER NOT NULL DEFAULT 0,
      idle_since INTEGER,
      auto_resumes INTEGER NOT NULL DEFAULT 0,
      CHECK (exit_reason IS NULL OR status = 'gone')
    ) STRICT;
    INSERT INTO sessions_v36 (rowid, session_id, name, role, card_id, project, machine, runtime,
      handle, cwd, status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
      cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
      auto_resumes)
      SELECT rowid, session_id, name, role, card_id, project, machine, runtime, handle, cwd,
        status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
        cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
        auto_resumes
      FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v36 RENAME TO sessions;
    CREATE UNIQUE INDEX sessions_live_name ON sessions (name) WHERE status <> 'gone';`,
  },
  {
    version: 37,
    // Every message has a type (`message` or `ask`) and may reply to an earlier message.
    // One reply per ask is kept by `answerMessage`, not by an index. The table is rebuilt;
    // the old `sqlite_sequence` value is carried over, so an id is never reused. An answer
    // whose `in_reply_to` is not below its own id gets a null `reply_to`.
    sql: `CREATE TABLE messages_v37 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK (type IN ('message', 'ask')),
      from_addr TEXT NOT NULL,
      to_addr TEXT NOT NULL,
      text TEXT NOT NULL,
      reply_to INTEGER REFERENCES messages (id),
      created_at INTEGER NOT NULL,
      acked_at INTEGER
    ) STRICT;
    INSERT INTO messages_v37 (id, type, from_addr, to_addr, text, reply_to, created_at, acked_at)
      SELECT id, CASE kind WHEN 'ask' THEN 'ask' ELSE 'message' END, from_addr, to_addr, text,
        CASE WHEN kind = 'answer' AND in_reply_to < id THEN in_reply_to END,
        created_at, acked_at
      FROM messages ORDER BY id;
    DELETE FROM sqlite_sequence WHERE name = 'messages_v37';
    INSERT INTO sqlite_sequence (name, seq)
      SELECT 'messages_v37', seq FROM sqlite_sequence WHERE name = 'messages';
    DROP TABLE messages;
    ALTER TABLE messages_v37 RENAME TO messages;
    CREATE INDEX messages_to ON messages (to_addr, acked_at);
    CREATE INDEX messages_reply_to ON messages (reply_to);`,
  },
  {
    version: 38,
    // `devd poll` answerer: how many model calls it made each UTC day, apart from the
    // pane check's count.
    sql: `CREATE TABLE answerer_calls (
      day TEXT PRIMARY KEY,
      calls INTEGER NOT NULL CHECK (calls >= 0)
    ) STRICT;`,
  },
  {
    version: 39,
    // The draft text of each spec review, so a repeat review can send the changed lines.
    sql: "ALTER TABLE spec_reviews ADD COLUMN draft TEXT;",
  },
  {
    version: 40,
    // When a running machine was first seen idle in the current idle stretch. Null means
    // not idle, or not seen yet; an existing row stays null.
    sql: "ALTER TABLE machine_power ADD COLUMN idle_since INTEGER CHECK (idle_since >= 0);",
  },
  {
    version: 41,
    // The tick's backoff of a refused Engineer resume: refusals in a row, the last reason
    // (first line) and the time before which the tick makes no resume call.
    sql: `CREATE TABLE resume_backoff (
      session_id TEXT PRIMARY KEY,
      refusals INTEGER NOT NULL CHECK (refusals >= 1),
      reason TEXT NOT NULL,
      until_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 42,
    // The tick's nudges of a TL or EM stuck on a permission prompt: a hash of the pane's last
    // lines (null until a read after an action succeeds), how far the nudges went, whether the
    // parent was told, whether the resend had no message to send, and whether the resend text
    // is typed and only its Enter is left.
    sql: `CREATE TABLE prompt_nudges (
      session_id TEXT PRIMARY KEY,
      watermark TEXT,
      state TEXT NOT NULL CHECK (state IN ('none','escaped','resent')),
      told INTEGER NOT NULL CHECK (told IN (0,1)),
      resend_skipped INTEGER NOT NULL CHECK (resend_skipped IN (0,1)),
      typed INTEGER NOT NULL DEFAULT 0 CHECK (typed IN (0,1))
    ) STRICT;`,
  },
  {
    version: 43,
    // The cards an EM or TL asks the Engineers to pick next, per project, in order.
    sql: `CREATE TABLE card_pins (
      project TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      card_id TEXT NOT NULL,
      PRIMARY KEY (project, position),
      UNIQUE (project, card_id)
    ) STRICT;`,
  },
  {
    version: 44,
    // One segment per launch or resume of a session, with the settings it asked for, and the
    // messages counted into it (once per message id). The statements can run again over a
    // store that already has the tables. A session from before this migration
    // gets one segment from its start, with no model.
    sql: `CREATE TABLE IF NOT EXISTS session_segments (
      segment_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      role TEXT NOT NULL,
      card_id TEXT,
      project TEXT,
      model TEXT,
      effort TEXT,
      devd_version TEXT,
      model_mismatch INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS session_segments_session ON session_segments (session_id, started_at);
    CREATE TABLE IF NOT EXISTS segment_messages (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      segment_id INTEGER NOT NULL,
      model TEXT,
      at INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      PRIMARY KEY (session_id, message_id)
    ) STRICT;
    INSERT INTO session_segments (session_id, started_at, role, card_id, project)
      SELECT session_id, started_at, role, card_id, project FROM sessions s
      WHERE NOT EXISTS (SELECT 1 FROM session_segments g WHERE g.session_id = s.session_id);`,
  },
  {
    version: 45,
    // A push to the owner that the push rules refused. `class` is null when the sender set none.
    sql: `CREATE TABLE IF NOT EXISTS refused_pushes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender TEXT NOT NULL,
      "class" TEXT,
      text TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS refused_pushes_sender ON refused_pushes (sender, id);`,
  },
  {
    version: 46,
    // The advisory quality score of a landed card: three 1..5 scores with a reason each, or
    // null scores with the error text when the judge gave no valid answer. The statement can
    // run again over a store that already has the table.
    sql: `CREATE TABLE IF NOT EXISTS quality_scores (
      card_id TEXT PRIMARY KEY,
      scope INTEGER CHECK (scope BETWEEN 1 AND 5),
      simplicity INTEGER CHECK (simplicity BETWEEN 1 AND 5),
      test_quality INTEGER CHECK (test_quality BETWEEN 1 AND 5),
      scope_reason TEXT,
      simplicity_reason TEXT,
      test_quality_reason TEXT,
      error TEXT,
      judge_model TEXT NOT NULL,
      rubric_version TEXT NOT NULL,
      at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 47,
    // A run manifest is one spawn of an Engineer, keyed by a run id. A role text file is
    // kept by content under its sha256; a manifest refers to it by that key.
    sql: `CREATE TABLE role_blobs (
      sha256 TEXT PRIMARY KEY,
      content BLOB NOT NULL
    ) STRICT;
    CREATE TABLE run_manifests (
      run_id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      card_title TEXT NOT NULL,
      card_description TEXT NOT NULL,
      acceptance_criteria TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      first_message TEXT NOT NULL,
      devd_version TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX run_manifests_card ON run_manifests (card_id, created_at);
    CREATE TABLE run_manifest_blobs (
      run_id TEXT NOT NULL REFERENCES run_manifests (run_id),
      name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      PRIMARY KEY (run_id, name)
    ) STRICT;`,
  },
  {
    version: 48,
    // The refused push keeps its kind, and its time is named `at`.
    sql: `ALTER TABLE refused_pushes RENAME COLUMN created_at TO at;
    ALTER TABLE refused_pushes ADD COLUMN kind TEXT;`,
  },
  {
    version: 49,
    // The Stop hook of an EM or TL no longer waits, so no such row stays in the hook.
    sql: "SELECT 1;",
    after: (db, now) => {
      db.run(
        `UPDATE sessions SET idle_since = ?
         WHERE status = 'waiting-in-hook' AND role IN ('em', 'tl') AND idle_since IS NULL`,
        [now],
      );
      db.run(
        `UPDATE sessions SET status = 'running'
         WHERE status = 'waiting-in-hook' AND role IN ('em', 'tl')`,
      );
    },
  },
  {
    version: 50,
    // How many times the Stop hook told an Engineer to go on in its current attempt.
    sql: `ALTER TABLE sessions ADD COLUMN nudges_in_attempt INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 51,
    // A card whose post-merge check waits for a dependency card; a claim marks a rerun.
    sql: `CREATE TABLE pmv_holds (
      card_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      dependency TEXT NOT NULL,
      held_at INTEGER NOT NULL,
      claimed_by TEXT,
      claimed_at INTEGER,
      PRIMARY KEY (card_id, commit_sha)
    ) STRICT;`,
  },
  {
    version: 52,
    // When devd marked a live session as being stopped for idleness (null: not marked).
    sql: `ALTER TABLE sessions ADD COLUMN stopping_since INTEGER;`,
  },
  {
    version: 53,
    // A session can end with the exit reason `idle`. SQLite cannot change a CHECK, so the
    // table is rebuilt; every row, its rowid and its index are kept.
    sql: `CREATE TABLE sessions_v53 (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('em', 'tl', 'engineer', 'groomer')),
      card_id TEXT,
      project TEXT,
      machine TEXT NOT NULL,
      runtime TEXT NOT NULL,
      handle TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'waiting-in-hook', 'gone')),
      started_at INTEGER NOT NULL,
      resumed_at INTEGER,
      final_usage_at INTEGER,
      exit_reason TEXT CHECK (exit_reason IN ('done', 'stop', 'wall-time', 'blocked', 'idle')),
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER,
      blocks_in_row INTEGER NOT NULL DEFAULT 0,
      idle_since INTEGER,
      auto_resumes INTEGER NOT NULL DEFAULT 0,
      nudges_in_attempt INTEGER NOT NULL DEFAULT 0,
      stopping_since INTEGER,
      CHECK (exit_reason IS NULL OR status = 'gone')
    ) STRICT;
    INSERT INTO sessions_v53 (rowid, session_id, name, role, card_id, project, machine, runtime,
      handle, cwd, status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
      cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
      auto_resumes, nudges_in_attempt, stopping_since)
      SELECT rowid, session_id, name, role, card_id, project, machine, runtime, handle, cwd,
        status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
        cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
        auto_resumes, nudges_in_attempt, stopping_since
      FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v53 RENAME TO sessions;
    CREATE UNIQUE INDEX sessions_live_name ON sessions (name) WHERE status <> 'gone';`,
  },
  {
    version: 54,
    // A TL's waiver keeps the evidence and the check that disproved the finding. It does not
    // count toward a PASS until the re-check sets `recheck` to `kept`; the owner's has all null.
    sql: `ALTER TABLE finding_waivers ADD COLUMN evidence TEXT;
    ALTER TABLE finding_waivers ADD COLUMN check_cmd TEXT;
    ALTER TABLE finding_waivers ADD COLUMN check_output TEXT;
    ALTER TABLE finding_waivers ADD COLUMN recheck TEXT CHECK (recheck IN ('pending','kept','removed'));`,
  },
  {
    version: 55,
    // `devd sessions` asks once per session whether its card is done. Without an index each
    // ask read the JSON of every event; the query in `hasCardDone` must match this expression.
    sql: `CREATE INDEX IF NOT EXISTS events_card_done ON events (json_extract(data, '$.card')) WHERE kind = 'card.done';`,
  },
  {
    version: 56,
    // The tick audit. audit_stalls holds, per running session, the hash of its pane, when that
    // hash was first seen (or last restarted) and whether the last pane read failed.
    // audit_sent holds, per finding key, the pane hash and time of the last delivered wake.
    sql: `CREATE TABLE IF NOT EXISTS audit_stalls (
      session_id TEXT PRIMARY KEY,
      pane_hash TEXT NOT NULL,
      since INTEGER NOT NULL,
      read_failed INTEGER NOT NULL DEFAULT 0 CHECK (read_failed IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS audit_sent (
      key TEXT PRIMARY KEY,
      sent_hash TEXT NOT NULL,
      sent_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 57,
    // The tick triage. triage_hashes holds, per session, the pane hash of its last triage call,
    // written when the call starts; state and reason hold its verdict once it ends (null while it runs). triage_calls counts the calls started each UTC day.
    sql: `CREATE TABLE IF NOT EXISTS triage_hashes (
      session_id TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      state TEXT CHECK (state IN ('working','asking','stuck','unsure')),
      reason TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE TABLE IF NOT EXISTS triage_calls (
      day TEXT PRIMARY KEY,
      calls INTEGER NOT NULL CHECK (calls >= 0)
    ) STRICT;`,
  },
  {
    version: 58,
    // A verification is kept per stage (static or full). A row from before the stages is a full
    // row with legacy = 1: its run did lint, the fix check and the full suite, so it also
    // counts as static.
    sql: `CREATE TABLE verifications_new (
      card_id TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      tree_id TEXT NOT NULL,
      stage TEXT NOT NULL CHECK (stage IN ('static', 'full')),
      legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
      passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
      verified_at INTEGER NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (card_id, base_commit, tree_id, stage)
    ) STRICT;
    INSERT INTO verifications_new (card_id, base_commit, tree_id, stage, legacy, passed,
      verified_at, result)
      SELECT card_id, base_commit, tree_id, 'full', 1, passed, verified_at, result
      FROM verifications;
    DROP TABLE verifications;
    ALTER TABLE verifications_new RENAME TO verifications;`,
  },
  {
    version: 59,
    // The hash of the session's own secret, set at spawn. HQ never holds the secret itself.
    // A session from before this migration keeps NULL. SQLite has no ADD COLUMN IF NOT EXISTS,
    // so the hook adds the column only when it is missing: the migration can run twice.
    sql: "SELECT 1",
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
      if (!columns.some((c) => c.name === "secret_hash"))
        db.run("ALTER TABLE sessions ADD COLUMN secret_hash TEXT");
    },
  },
  {
    version: 60,
    // One row per start of a TL model turn: the time, the session name and the cause. The
    // identity of each delivery is kept apart, so a retried delivery writes no second row.
    // IF NOT EXISTS: the migration can run twice, as migration 59 can.
    sql: `CREATE TABLE IF NOT EXISTS tl_wakes (
      time INTEGER NOT NULL,
      session TEXT NOT NULL,
      cause TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tl_wakes_time ON tl_wakes(time);
    CREATE TABLE IF NOT EXISTS tl_wake_deliveries (delivery TEXT PRIMARY KEY) STRICT;`,
  },
  {
    version: 61,
    // Idle time of a running machine already counted: one row is one stretch from from_ms to
    // to_ms. Rows older than 24 h are deleted by each write.
    sql: `CREATE TABLE IF NOT EXISTS machine_idle_intervals (
      alias TEXT NOT NULL,
      from_ms INTEGER NOT NULL,
      to_ms INTEGER NOT NULL CHECK (to_ms >= from_ms)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS machine_idle_intervals_alias ON machine_idle_intervals(alias, to_ms);`,
  },
  {
    version: 62,
    // The text of an owner prompt in a TL or EM session and the context it answered, copied at
    // capture time. This is the only table that may hold owner prompt text: the events table,
    // the log and every export keep no text. context_kind is ask, answer, tell, event or none.
    sql: `CREATE TABLE IF NOT EXISTS owner_prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL UNIQUE,
      at INTEGER NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      project TEXT NOT NULL,
      card_id TEXT,
      text TEXT NOT NULL,
      truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
      context_kind TEXT NOT NULL CHECK (context_kind IN ('ask','answer','tell','event','none')),
      context_ref INTEGER,
      context_text TEXT NOT NULL
    ) STRICT;`,
  },
  {
    version: 63,
    // The uids of the owner prompts HQ has taken from a worker. A repeated call of one prompt
    // finds its uid here and stores nothing. The table holds no text.
    sql: `CREATE TABLE IF NOT EXISTS ingested_uids (
      uid TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 64,
    // The owner prompt an answer relays, set by `devd answer --owner-prompt`. It holds an
    // owner_prompts id and no text; a purge of the prompt leaves the number behind.
    // Run again on a store rewound by a test, so the column is added only when it is missing.
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(messages)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "owner_prompt_id"))
        return;
      db.run("ALTER TABLE messages ADD COLUMN owner_prompt_id INTEGER");
    },
  },
  {
    version: 65,
    // The default action and the deadline of an ask to the owner, and when the tick took the
    // default. A separate table: the messages table keeps its columns.
    sql: `CREATE TABLE IF NOT EXISTS owner_ask_defaults (
      message_id INTEGER PRIMARY KEY,
      default_text TEXT NOT NULL,
      deadline_at INTEGER NOT NULL,
      resolved_at INTEGER
    ) STRICT;`,
  },
  {
    version: 66,
    // A session on a machine devd cannot reach is `unreachable`: neither running nor gone. The
    // row keeps the error, the cloud power state, the last activity, the unit liveness when
    // known, when the episode began and the state to return to.
    sql: "SELECT 1",
    // The rebuild reads `secret_hash`; a store rewound by a test may lack the column.
    after: (db) => {
      const cols = db.query("PRAGMA table_info(sessions)").all();
      if (!cols.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "secret_hash"))
        db.run("ALTER TABLE sessions ADD COLUMN secret_hash TEXT");
      db.run(`CREATE TABLE sessions_v66 (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('em', 'tl', 'engineer', 'groomer')),
      card_id TEXT,
      project TEXT,
      machine TEXT NOT NULL,
      runtime TEXT NOT NULL,
      handle TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'waiting-in-hook', 'gone', 'unreachable')),
      started_at INTEGER NOT NULL,
      resumed_at INTEGER,
      final_usage_at INTEGER,
      exit_reason TEXT CHECK (exit_reason IN ('done', 'stop', 'wall-time', 'blocked', 'idle')),
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER,
      blocks_in_row INTEGER NOT NULL DEFAULT 0,
      idle_since INTEGER,
      auto_resumes INTEGER NOT NULL DEFAULT 0,
      nudges_in_attempt INTEGER NOT NULL DEFAULT 0,
      stopping_since INTEGER,
      secret_hash TEXT,
      unreachable_error TEXT,
      power_state TEXT,
      last_activity_at INTEGER,
      liveness TEXT,
      unreachable_since INTEGER,
      unreachable_from TEXT CHECK (unreachable_from IN ('running', 'waiting-in-hook')),
      CHECK (exit_reason IS NULL OR status = 'gone')
    ) STRICT;
    INSERT INTO sessions_v66 (rowid, session_id, name, role, card_id, project, machine, runtime,
      handle, cwd, status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
      cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
      auto_resumes, nudges_in_attempt, stopping_since, secret_hash)
      SELECT rowid, session_id, name, role, card_id, project, machine, runtime, handle, cwd,
        status, started_at, resumed_at, final_usage_at, exit_reason, input_tokens,
        cache_read_tokens, cache_creation_tokens, output_tokens, blocks_in_row, idle_since,
        auto_resumes, nudges_in_attempt, stopping_since, secret_hash
      FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_v66 RENAME TO sessions;
    CREATE UNIQUE INDEX sessions_live_name ON sessions (name) WHERE status <> 'gone';`);
    },
  },
  {
    version: 67,
    sql: `CREATE TABLE IF NOT EXISTS unanswered_ask_alerts (
      ask_id INTEGER PRIMARY KEY REFERENCES messages(id),
      sent_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    version: 68,
    // The tick asks, for each gone or blocked row, whether its key and action have an act, and the scan
    // asks for the newest exit of each session. Without an index each ask read the JSON of every
    // event of its kind. The queries `hasTickActAfter`, `latestExitOf` and `latestExitTimes` must match
    // these expressions, so their work does not grow with the history.
    sql: `CREATE INDEX IF NOT EXISTS events_tick_act_key ON events (json_extract(data, '$.key'), json_extract(data, '$.action')) WHERE kind = 'tick.act';
CREATE INDEX IF NOT EXISTS events_session_exit ON events (json_extract(data, '$.session')) WHERE kind = 'session.exit';
CREATE INDEX IF NOT EXISTS events_session_exit_at ON events (json_extract(data, '$.session'), at) WHERE kind = 'session.exit';`,
  },
  {
    version: 69,
    sql: `CREATE INDEX IF NOT EXISTS events_by_card ON events (json_extract(data, '$.card')) WHERE json_valid(data);
    CREATE INDEX IF NOT EXISTS events_by_session ON events (json_extract(data, '$.session')) WHERE json_valid(data);
    CREATE INDEX IF NOT EXISTS events_by_kind ON events (kind);
    CREATE INDEX IF NOT EXISTS events_pointer_message ON events (json_extract(data, '$.message')) WHERE kind = 'message.pointer-pushed' AND json_valid(data);
    CREATE TABLE IF NOT EXISTS spec_decision_cursor (id INTEGER NOT NULL) STRICT;
    INSERT INTO spec_decision_cursor (id) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM spec_decision_cursor);
    CREATE TABLE IF NOT EXISTS spec_decision_lookup (card TEXT NOT NULL, notice INTEGER NOT NULL, PRIMARY KEY(card, notice)) STRICT;`,
  },
  {
    version: 70,
    // Answer lookups match recipient, sender, and a later message id.
    sql: `CREATE INDEX IF NOT EXISTS messages_reply_search ON messages (to_addr, from_addr, id);`,
  },
  {
    version: 71,
    // Who stopped the current attempt, and why. A resume clears both.
    // The hook adds each column only when it is missing, so the migration can run twice.
    sql: "SELECT 1",
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
      for (const name of ["stop_actor", "stop_reason"])
        if (!columns.some((c) => c.name === name))
          db.run(`ALTER TABLE sessions ADD COLUMN ${name} TEXT`);
    },
  },
  {
    version: 72,
    // A card respawned after it landed had a merge time before its spawn time.
    sql: `UPDATE cards SET wall_time_ms = NULL WHERE wall_time_ms < 0;`,
  },
  {
    version: 73,
    // The ready-low wake asks for the failed tells of one key. `TL_WAKE_FAILED_AFTER_SQL` must match
    // this expression, so the work does not grow with the history.
    sql: `CREATE INDEX IF NOT EXISTS events_tlwake_failed_key ON events (json_extract(data, '$.key')) WHERE kind = 'tlwake.failed';`,
  },
  {
    version: 74,
    // The wake reads the park state of one card. `LATEST_PARK_EVENT_SQL` must match this expression.
    sql: `CREATE INDEX IF NOT EXISTS events_park_card ON events (json_extract(data, '$.card')) WHERE kind IN ('card.parked', 'card.unparked');`,
  },
  {
    version: 75,
    // The card an ask names, set by `devd ask --card`. An open ask to the owner or the EM with a
    // card id holds that card against an automatic resume. Null for an ask that names no card.
    // Run again on a store rewound by a test, so the column is added only when it is missing.
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(messages)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "card_id")) return;
      db.run("ALTER TABLE messages ADD COLUMN card_id TEXT");
    },
  },
  {
    version: 76,
    // `unansweredAsksFrom` reads the asks of a few senders, and `eventsWithKey` the events of one
    // key, so the work does not grow with the message or event history.
    // `EVENTS_WITH_KEY_SQL` must match the second expression.
    sql: `CREATE INDEX IF NOT EXISTS messages_from ON messages (from_addr, type);
    CREATE INDEX IF NOT EXISTS events_kind_key ON events (kind, json_extract(data, '$.key')) WHERE json_valid(data);`,
  },
  {
    version: 77,
    // An ask closes once it is answered, settled, or its sender is gone; `closed_at` and
    // `close_reason` record when and why. `escalated_from` names the ask an escalation copy
    // was written for, so a copy is never counted as an ask of the address it was sent from.
    // The transcript tables hold what a measure folded from each transcript file and how far
    // it read, so the next measure reads only the bytes after that offset.
    sql: `CREATE TABLE IF NOT EXISTS transcript_sessions (
      session_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS transcript_files (
      session_id TEXT NOT NULL,
      path TEXT NOT NULL,
      ino INTEGER NOT NULL,
      offset INTEGER NOT NULL,
      PRIMARY KEY (session_id, path)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS transcript_entries (
      session_id TEXT NOT NULL,
      path TEXT NOT NULL,
      named INTEGER NOT NULL,
      entry_key TEXT NOT NULL,
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_creation_tokens INTEGER,
      output_tokens INTEGER,
      tool_bucket TEXT,
      timed_at INTEGER,
      timed_model TEXT,
      timed_input_tokens INTEGER,
      timed_cache_read_tokens INTEGER,
      timed_cache_creation_tokens INTEGER,
      timed_output_tokens INTEGER,
      PRIMARY KEY (session_id, path, named, entry_key)
    ) STRICT;`,
    after: (db) => {
      const has = new Set(
        db
          .query("PRAGMA table_info(messages)")
          .all()
          .map((c) => z.looseObject({ name: z.string() }).parse(c).name),
      );
      if (!has.has("closed_at")) db.run("ALTER TABLE messages ADD COLUMN closed_at INTEGER");
      if (!has.has("close_reason")) db.run("ALTER TABLE messages ADD COLUMN close_reason TEXT");
      if (!has.has("escalated_from"))
        db.run("ALTER TABLE messages ADD COLUMN escalated_from INTEGER");
      db.run(`CREATE INDEX IF NOT EXISTS messages_open_asks ON messages (from_addr)
        WHERE type = 'ask' AND closed_at IS NULL`);
      db.run("CREATE INDEX IF NOT EXISTS sessions_name ON sessions (name)");
      db.run(`UPDATE messages SET escalated_from = x.parent
        FROM (SELECT json_extract(data, '$.ask') AS child, json_extract(data, '$.message') AS parent
              FROM events WHERE kind = 'ask.escalated' AND json_valid(data)) AS x
        WHERE messages.id = x.child AND typeof(x.parent) = 'integer'
          AND messages.escalated_from IS NULL`);
    },
  },
  {
    version: 78,
    // The key reads (`eventWhere`, `eventExists`, `eachEventNewestFirst`) find the few events of
    // one value of a field, and `eventsOfKind` with `since` the newest events of a kind. The
    // `kind, card` reads use the prefix of the card and connection index. `readCardState` reads
    // one tracker card. `events_kind_key` already serves the `key` field.
    sql: "SELECT 1",
    indexes: [
      eventFieldIndex("events_kind_card_connection", ["card", "connection"]),
      eventFieldIndex("events_kind_session", ["session"]),
      eventFieldIndex("events_kind_project", ["project"]),
      eventFieldIndex("events_kind_message", ["message"]),
      eventFieldIndex("events_kind_notice", ["notice"]),
      {
        name: "events_kind_at",
        sql: "CREATE INDEX IF NOT EXISTS events_kind_at ON events (kind, at) WHERE at >= 0",
      },
      {
        name: "tracker_cards_linear",
        sql: "CREATE INDEX IF NOT EXISTS tracker_cards_linear ON tracker_cards (linear_id, connection)",
      },
    ],
  },
  {
    version: 79,
    // Stored folds (`Store.fold`): a state built from the events of some kinds and the last
    // event id it covers, so a read applies only the events written since.
    sql: EVENT_FOLDS_SQL,
  },
  {
    version: 80,
    sql: `CREATE TABLE IF NOT EXISTS pmv_waits (
      card_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      criterion INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('release', 'environment')),
      version TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (card_id, commit_sha, criterion)
    ) STRICT`,
  },
  {
    version: 81,
    sql: `ALTER TABLE pmv_waits RENAME TO pmv_waits_v80;
    CREATE TABLE pmv_waits (
      card_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      criterion INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('release', 'environment', 'dependency')),
      version TEXT NOT NULL,
      at INTEGER NOT NULL,
      dependency TEXT,
      claimed_by TEXT,
      claimed_at INTEGER,
      CHECK ((kind = 'dependency') = (dependency IS NOT NULL)),
      CHECK (kind != 'dependency' OR criterion = 0),
      PRIMARY KEY (card_id, commit_sha, criterion, kind)
    ) STRICT;
    INSERT INTO pmv_waits (card_id, commit_sha, criterion, kind, version, at)
      SELECT card_id, commit_sha, criterion, kind, version, at FROM pmv_waits_v80;
    INSERT INTO pmv_waits
      (card_id, commit_sha, criterion, kind, version, at, dependency, claimed_by, claimed_at)
      SELECT card_id, commit_sha, 0, 'dependency', 'migrated', held_at,
        dependency, claimed_by, claimed_at FROM pmv_holds;
    DROP TABLE pmv_holds;
    DROP TABLE pmv_waits_v80;`,
  },
  {
    version: 82,
    sql: `ALTER TABLE sessions ADD COLUMN repo_key TEXT;
    ALTER TABLE sessions ADD COLUMN clone_root TEXT;`,
  },
  {
    version: 83,
    sql: `ALTER TABLE worktrees ADD COLUMN clone_root TEXT;
          ALTER TABLE worktrees ADD COLUMN retained INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    version: 84,
    // A card can change several repos. `card_repos` is the card's membership, in order. A
    // worktree and a verification are kept per repo. A one-repo card uses the key ''.
    sql: `CREATE TABLE IF NOT EXISTS card_repos (
      card_id TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      repo_key TEXT NOT NULL,
      PRIMARY KEY (card_id, repo_key),
      UNIQUE (card_id, position)
    ) STRICT;
    CREATE TABLE worktrees_new (
      card_id TEXT NOT NULL,
      machine TEXT NOT NULL,
      path TEXT NOT NULL,
      branch TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      clone_root TEXT,
      retained INTEGER NOT NULL DEFAULT 0,
      repo_key TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (card_id, machine, repo_key)
    ) STRICT;
    INSERT INTO worktrees_new (card_id, machine, path, branch, created_at, clone_root, retained)
      SELECT card_id, machine, path, branch, created_at, clone_root, retained FROM worktrees;
    DROP TABLE worktrees;
    ALTER TABLE worktrees_new RENAME TO worktrees;
    CREATE TABLE verifications_new (
      card_id TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      tree_id TEXT NOT NULL,
      stage TEXT NOT NULL CHECK (stage IN ('static', 'full')),
      legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),
      passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
      verified_at INTEGER NOT NULL,
      result TEXT NOT NULL,
      repo_key TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (card_id, base_commit, tree_id, stage, repo_key)
    ) STRICT;
    INSERT INTO verifications_new (card_id, base_commit, tree_id, stage, legacy, passed,
      verified_at, result)
      SELECT card_id, base_commit, tree_id, stage, legacy, passed, verified_at, result
      FROM verifications;
    DROP TABLE verifications;
    ALTER TABLE verifications_new RENAME TO verifications;`,
  },
  {
    version: 85,
    // The landing of one repo of a card of several repositories. `merged_at` is null from the
    // write before the push until the default branch holds the commit.
    sql: `CREATE TABLE IF NOT EXISTS repo_landings (
      card_id TEXT NOT NULL,
      repo_key TEXT NOT NULL,
      repo TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      head_tree TEXT NOT NULL,
      changed_files INTEGER NOT NULL CHECK (changed_files >= 0),
      at INTEGER NOT NULL,
      merged_at INTEGER,
      PRIMARY KEY (card_id, repo_key)
    ) STRICT;`,
  },
  {
    version: 86,
    // A card spawned before its membership was stored has worktrees of several repos and no
    // `card_repos` rows: it would be judged and shipped as a one-repo card. Its membership is
    // the repos of its worktrees on the machine of its newest Engineer, that Engineer's own
    // repo first, then the others by creation. Rows on other machines can be stale.
    sql: `WITH newest AS (
        SELECT card_id, machine, cwd, repo_key FROM (
          SELECT card_id, machine, cwd, repo_key, ROW_NUMBER() OVER (
            PARTITION BY card_id ORDER BY started_at DESC, rowid DESC) AS n
          FROM sessions WHERE role = 'engineer' AND card_id IS NOT NULL
        ) WHERE n = 1
      ),
      found AS (
        SELECT w.card_id, w.repo_key, w.created_at, w.rowid AS r,
          (w.repo_key = COALESCE(s.repo_key, '') OR s.cwd = w.path
            OR substr(s.cwd, 1, length(w.path) + 1) = w.path || '/') AS own
        FROM worktrees w JOIN newest s ON s.card_id = w.card_id AND s.machine = w.machine
        WHERE w.repo_key != ''
          AND NOT EXISTS (SELECT 1 FROM card_repos c WHERE c.card_id = w.card_id)
      )
      INSERT INTO card_repos (card_id, position, repo_key)
      SELECT card_id, ROW_NUMBER() OVER (PARTITION BY card_id ORDER BY own DESC, created_at, r) - 1,
        repo_key
      FROM found
      WHERE card_id IN (SELECT card_id FROM found GROUP BY card_id HAVING COUNT(*) > 1);`,
  },
  {
    // The extra tools and the model a spawn chose for an Engineer, kept for its resumes.
    // `extra_tools` is a JSON array of tool names. Null means none. Like migration 59, the
    // hook adds a column only when it is missing: the migration can run twice.
    version: 87,
    sql: "SELECT 1",
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
      for (const name of ["extra_tools", "launch_model"])
        if (!columns.some((c) => c.name === name))
          db.run(`ALTER TABLE sessions ADD COLUMN ${name} TEXT`);
    },
  },
  {
    // The time of the newest audit pass whose pane showed the busy line. Null: no such pass
    // yet. The hook adds the column only when it is missing, as migration 87 does.
    version: 88,
    sql: "SELECT 1",
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(audit_stalls)").all();
      if (!columns.some((c) => c.name === "busy_at"))
        db.run("ALTER TABLE audit_stalls ADD COLUMN busy_at INTEGER");
    },
  },
  {
    // Each `card.landed` event gets `seq`, in event-id order, per card. The newest of a card
    // gets `commit` and `repos` as null, which equal no landing identity: a legacy row cannot
    // tell a completed commit from a provisional one, so the next ship records a new landing.
    version: 89,
    sql: "SELECT 1",
    after: (db) => {
      const rows = db
        .query<{ id: number; card: string }, []>(
          `SELECT id, json_extract(data, '$.card') AS card FROM events
           WHERE kind = 'card.landed' AND json_valid(data)
             AND json_type(data, '$.card') = 'text' AND json_type(data, '$.seq') IS NULL
           ORDER BY id`,
        )
        .all();
      const count = new Map<string, number>();
      const last = new Map<string, number>();
      for (const r of rows) last.set(r.card, r.id);
      const set = db.query("UPDATE events SET data = json_set(data, '$.seq', $seq) WHERE id = $id");
      const newest = db.query(
        "UPDATE events SET data = json_set(data, '$.commit', json('null'), '$.repos', json('null')) WHERE id = $id",
      );
      for (const r of rows) {
        const seq = (count.get(r.card) ?? 0) + 1;
        count.set(r.card, seq);
        set.run({ id: r.id, seq });
        if (last.get(r.card) === r.id) newest.run({ id: r.id });
      }
    },
  },
  {
    // The newest review row of the card when its newest landing was recorded. The review
    // budget counts only rows after it. 0: every row counts.
    version: 90,
    sql: "SELECT 1",
    // The hook adds the column only when it is missing, as migration 88 does.
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(review_budgets)").all();
      if (!columns.some((c) => c.name === "review_from"))
        db.run("ALTER TABLE review_budgets ADD COLUMN review_from INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // The `sessions` role CHECK accepts `planner`. The table is rebuilt from its own stored
    // definition, so every column added since migration 66 is kept. Run again on a table that
    // already accepts `planner`, it does nothing.
    version: 91,
    sql: "SELECT 1",
    after: (db) => {
      const def = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
        )
        .get();
      if (def === null || def.sql.includes("'planner'")) return;
      const widened = def.sql.replace("'groomer')", "'groomer', 'planner')");
      if (widened === def.sql) throw new Error("sessions role CHECK not found");
      const indexes = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND sql IS NOT NULL",
        )
        .all();
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(sessions)")
        .all()
        .map((c) => `"${c.name}"`)
        .join(", ");
      db.run(widened.replace(/CREATE TABLE\s+"?sessions"?/i, "CREATE TABLE sessions_v91"));
      db.run(`INSERT INTO sessions_v91 (rowid, ${columns}) SELECT rowid, ${columns} FROM sessions`);
      db.run("DROP TABLE sessions");
      db.run("ALTER TABLE sessions_v91 RENAME TO sessions");
      for (const i of indexes) db.run(i.sql);
    },
  },
  {
    // Whether the session is a Tester: the Engineer spawn of its card replaces it once it is
    // idle. Null: not a Tester. The hook adds the column only when it is missing.
    version: 92,
    sql: "SELECT 1",
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
      if (!columns.some((c) => c.name === "tester"))
        db.run("ALTER TABLE sessions ADD COLUMN tester INTEGER");
    },
  },
  {
    // The one HQ ship lease of a repo, and the cards that wait for it in the order they asked.
    version: 93,
    sql: `CREATE TABLE IF NOT EXISTS ship_leases (
      repo TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      taken_at INTEGER NOT NULL,
      renewed_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ship_lease_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      card_id TEXT NOT NULL,
      seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      UNIQUE (repo, card_id)
    ) STRICT;`,
  },
  {
    // Shipping holds no central lock: the push is the only step that can lose a race.
    version: 94,
    sql: `DROP TABLE IF EXISTS ship_leases;
    DROP TABLE IF EXISTS ship_lease_queue;`,
  },
  {
    // The tick's backoff of a failed repair action (tell, resume or spawn) of a card: the
    // failures in a row and the time before which the tick tries nothing for the card.
    version: 95,
    sql: `CREATE TABLE IF NOT EXISTS repair_backoff (
      card_id TEXT PRIMARY KEY,
      failures INTEGER NOT NULL CHECK (failures >= 1),
      until_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    // The milestones a project works, in priority order, and the projects whose old
    // `current_milestone` config value was copied into the list once.
    version: 96,
    sql: `CREATE TABLE IF NOT EXISTS milestone_sets (
      project TEXT NOT NULL,
      position INTEGER NOT NULL CHECK (position >= 0),
      name TEXT NOT NULL,
      PRIMARY KEY (project, position),
      UNIQUE (project, name)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS milestone_set_imported (project TEXT PRIMARY KEY) STRICT;`,
  },
  {
    // Each turn row names its tool and the tool's CLI version, and each review row names the
    // tool, model, model version and tokens of its call. The hook adds a column only when it
    // is missing, as migration 87 does.
    version: 97,
    sql: "SELECT 1",
    after: (db) => {
      const add: Record<string, readonly string[]> = {
        segment_messages: ["tool TEXT", "cli_version TEXT"],
        transcript_entries: ["timed_version TEXT"],
        review_verdicts: REVIEW_CALL_COLUMNS,
        spec_reviews: REVIEW_CALL_COLUMNS,
        pmv_verdicts: REVIEW_CALL_COLUMNS,
      };
      for (const [table, columns] of Object.entries(add)) {
        const have = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
        for (const column of columns)
          if (!have.some((c) => c.name === column.split(" ")[0]))
            db.run(`ALTER TABLE ${table} ADD COLUMN ${column}`);
      }
    },
  },
  {
    // The repo-level recipes of `devd needs add`: a check that exits 0 when the need is met, an
    // install, and the status the last run left. The tick reads the status and runs nothing.
    version: 98,
    sql: `CREATE TABLE IF NOT EXISTS needs (
      repo TEXT NOT NULL,
      name TEXT NOT NULL,
      install TEXT NOT NULL,
      check_cmd TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('missing', 'installing', 'ready')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (repo, name)
    ) STRICT;`,
  },
  {
    // Machine-level needs share the `needs` table: repo '' , a `machines` list ('all' or names)
    // and `sudo`. `machine_checks` holds the result of each machine's last check. The former
    // all-VM tool list is seeded here, one row per name, so one list covers every level.
    version: 99,
    sql: `CREATE TABLE IF NOT EXISTS machine_checks (
      machine TEXT NOT NULL,
      name TEXT NOT NULL,
      has INTEGER NOT NULL CHECK (has IN (0, 1)),
      checked_at INTEGER NOT NULL,
      PRIMARY KEY (machine, name)
    ) STRICT;`,
    after: (db) => {
      const have = z
        .array(z.looseObject({ name: z.string() }))
        .parse(db.query("PRAGMA table_info(needs)").all());
      for (const column of [
        "level TEXT NOT NULL DEFAULT 'repo'",
        "machines TEXT NOT NULL DEFAULT ''",
        "sudo INTEGER NOT NULL DEFAULT 0",
      ])
        if (!have.some((c) => c.name === column.split(" ")[0]))
          db.run(`ALTER TABLE needs ADD COLUMN ${column}`);
      // `false` as the install: devd cannot install these. A missing one is refused at session
      // start by preflight, so no EM message is needed here (sudo is 0).
      for (const t of SEEDED_TOOLS)
        db.run(
          `INSERT OR IGNORE INTO needs
             (repo, name, install, check_cmd, status, updated_at, level, machines, sudo)
           VALUES ('', '${t}', 'false', 'command -v ${t}', 'missing', 0, 'machine', 'all', 0)`,
        );
    },
  },
  {
    // How soon a message matters: the code that sends it sets it, and the tick turns it into a
    // wake time. A row stored before this column reads as `high`, the one urgency that wakes
    // at once under the default config. The due time is not a column: it is `created_at` plus
    // the delay of the urgency, so it is on the row and survives a restart.
    version: 100,
    sql: "SELECT 1;",
    // An open on a database that already has the column (a reset `user_version`) adds nothing.
    after: (db) => {
      const have = z
        .array(z.looseObject({ name: z.string() }))
        .parse(db.query("PRAGMA table_info(messages)").all());
      if (!have.some((c) => c.name === "urgency"))
        db.run(
          `ALTER TABLE messages ADD COLUMN urgency TEXT NOT NULL DEFAULT 'high'
             CHECK (urgency IN ('high', 'med', 'low'))`,
        );
    },
  },
  {
    // The wait an Engineer states with `devd waiting`: its reason, start and length, and the
    // total minutes of renewals for one reason. The hook adds each column only when it is
    // missing, so the migration can run twice. A row from before it has no wait.
    version: 101,
    sql: "SELECT 1;",
    after: (db) => {
      const have = z
        .array(z.looseObject({ name: z.string() }))
        .parse(db.query("PRAGMA table_info(sessions)").all());
      const added: [string, string][] = [
        ["wait_reason", "TEXT"],
        ["wait_started_at", "INTEGER"],
        ["wait_minutes", "INTEGER"],
        ["wait_total_reason", "TEXT"],
        ["wait_total_minutes", "INTEGER"],
      ];
      for (const [name, type] of added)
        if (!have.some((c) => c.name === name))
          db.run(`ALTER TABLE sessions ADD COLUMN ${name} ${type}`);
    },
  },
  {
    // When a pushed commit's CI result was last read, and whether it is final. Kept in the
    // file so a restart does not read every commit again.
    version: 102,
    sql: `CREATE TABLE IF NOT EXISTS ci_reads (
      repo TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
      PRIMARY KEY (repo, commit_sha)
    ) STRICT`,
  },
  {
    // When each session last made progress: the time of its newest push, verify, review or
    // ship result, done, ask, stuck, criterion proof or card comment. The no-progress rule
    // of the tick reads it.
    version: 103,
    sql: `CREATE TABLE IF NOT EXISTS session_progress (
      session_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    ) STRICT`,
  },
  {
    // Whether the session is a verifier: devd starts it on a landed card, in the card's
    // worktree, to check the post-merge criteria. Null: not a verifier.
    version: 104,
    sql: "SELECT 1",
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
      if (!columns.some((c) => c.name === "verifier"))
        db.run("ALTER TABLE sessions ADD COLUMN verifier INTEGER");
    },
  },
  {
    version: 105,
    sql: "SELECT 1;",
    after: (db) => {
      const columns = db.query<{ name: string }, []>("PRAGMA table_info(sessions)").all();
      for (const name of [
        "launch_runner",
        "launch_provider",
        "native_session_id",
        "native_start_hash",
      ])
        if (!columns.some((column) => column.name === name))
          db.run(`ALTER TABLE sessions ADD COLUMN ${name} TEXT`);
    },
  },
  {
    // Authoritative review attempts are never writable through the generic event interface.
    version: 106,
    sql: `CREATE TABLE IF NOT EXISTS spec_evidence_attempts (
      id INTEGER PRIMARY KEY,
      card TEXT NOT NULL,
      project TEXT NOT NULL,
      environment TEXT NOT NULL,
      binding TEXT NOT NULL,
      draft_sha256 TEXT NOT NULL,
      review_round INTEGER,
      UNIQUE (card, review_round)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS spec_evidence_attempts_card ON spec_evidence_attempts (card, id DESC);`,
  },
  {
    // A verifier may report CANNOT_JUDGE; the stored verdict then allows it. SQLite cannot
    // change a CHECK in place, so the table is rebuilt with every row kept.
    version: 107,
    sql: "SELECT 1",
    after: (db) => {
      const shared = db
        .query<{ name: string }, []>("PRAGMA table_info(pmv_verdicts)")
        .all()
        .map((c) => c.name)
        // Columns of migration 136 are not in this version of the table; a rewound store has them.
        .filter((name) => !name.startsWith("design_"));
      db.run(`CREATE TABLE pmv_verdicts_v107 (
        card_id TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK (verdict IN ('PASS','FAIL','CANNOT_JUDGE')),
        criteria TEXT NOT NULL,
        at INTEGER NOT NULL,
        ${REVIEW_CALL_COLUMNS.join(",\n        ")},
        PRIMARY KEY (card_id, commit_sha)
      ) STRICT`);
      const copied = shared.join(", ");
      db.run(`INSERT INTO pmv_verdicts_v107 (${copied}) SELECT ${copied} FROM pmv_verdicts`);
      db.run("DROP TABLE pmv_verdicts");
      db.run("ALTER TABLE pmv_verdicts_v107 RENAME TO pmv_verdicts");
    },
  },
  {
    // A carried PASS names the exact review row it was carried from, so a report never has to
    // guess the original by tree. Null for a row a review gave and for a row stored before this.
    version: 108,
    sql: "SELECT 1",
    after: (db) => {
      const have = db.query<{ name: string }, []>("PRAGMA table_info(review_verdicts)").all();
      if (!have.some((c) => c.name === "carried_from_id"))
        db.run("ALTER TABLE review_verdicts ADD COLUMN carried_from_id INTEGER");
    },
  },
  {
    version: 109,
    sql: `CREATE TABLE IF NOT EXISTS lead_policy_snapshots (
      lane TEXT NOT NULL,
      card_id TEXT NOT NULL,
      policy TEXT,
      PRIMARY KEY (lane, card_id)
    ) STRICT;`,
  },
  {
    // The port range of a card on a machine, so a resume gets the range it had.
    version: 110,
    sql: `CREATE TABLE IF NOT EXISTS card_ports (
      card_id TEXT PRIMARY KEY,
      machine TEXT NOT NULL,
      port_base INTEGER NOT NULL,
      allocated_at INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    // A live verifier and a live Engineer of one card may share the name `eng:<card>`.
    version: 111,
    sql: `DROP INDEX IF EXISTS sessions_live_name;
    CREATE UNIQUE INDEX sessions_live_name ON sessions (name, COALESCE(verifier, 0)) WHERE status <> 'gone';`,
  },
  {
    version: 112,
    // The kind of a message that devd's own code sends; null on an older row and on a message
    // that a person or a model session sends. Added only when missing, like `owner_prompt_id`.
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(messages)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "message_kind"))
        return;
      db.run("ALTER TABLE messages ADD COLUMN message_kind TEXT");
    },
  },
  {
    // Causes that block several cards: the names of each project by kind, one row for each gap
    // (project, kind, resource) with its state, and one row for each change of a gap.
    version: 113,
    sql: `CREATE TABLE IF NOT EXISTS gap_resources (
      project TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (project, kind, name)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      cause_kind TEXT NOT NULL,
      resource TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN
        ('open', 'reported', 'approved', 'declined', 'fix-landed', 'fixed', 'reopened')),
      cards TEXT NOT NULL,
      count_at_report INTEGER NOT NULL DEFAULT 0,
      waiting_at INTEGER,
      landed_at INTEGER,
      UNIQUE (project, cause_kind, resource)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gap_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gap_id INTEGER NOT NULL REFERENCES gaps(id),
      change TEXT NOT NULL CHECK (change IN ('report', 'answer', 'fix-card', 'check')),
      at INTEGER NOT NULL,
      by TEXT NOT NULL,
      detail TEXT NOT NULL
    ) STRICT;`,
  },
  {
    version: 114,
    // 1 on a message that `messages.quiet_kinds` stored as read; null on every other row.
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(messages)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "quiet")) return;
      db.run("ALTER TABLE messages ADD COLUMN quiet INTEGER");
    },
  },
  {
    // The `sessions` role CHECK accepts `operator`. The table is rebuilt from its own stored
    // definition, as migration 91 did for `planner`; on a table that already accepts
    // `operator` it does nothing.
    version: 115,
    sql: "SELECT 1",
    after: (db) => {
      const def = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
        )
        .get();
      if (def === null || def.sql.includes("'operator'")) return;
      const widened = def.sql.includes("'planner'")
        ? def.sql.replace("'planner')", "'planner', 'operator')")
        : def.sql.replace("'groomer')", "'groomer', 'planner', 'operator')");
      if (widened === def.sql) throw new Error("sessions role CHECK not found");
      const indexes = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND sql IS NOT NULL",
        )
        .all();
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(sessions)")
        .all()
        .map((c) => `"${c.name}"`)
        .join(", ");
      db.run(widened.replace(/CREATE TABLE\s+"?sessions"?/i, "CREATE TABLE sessions_v115"));
      db.run(
        `INSERT INTO sessions_v115 (rowid, ${columns}) SELECT rowid, ${columns} FROM sessions`,
      );
      db.run("DROP TABLE sessions");
      db.run("ALTER TABLE sessions_v115 RENAME TO sessions");
      for (const i of indexes) db.run(i.sql);
    },
  },
  {
    // The `sessions` role CHECK accepts `retro`, the weekly retro session. The table is rebuilt
    // from its own stored definition, as migration 115 did for `operator`; on a table that
    // already accepts `retro` it does nothing.
    version: 116,
    sql: "SELECT 1",
    after: (db) => {
      const def = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
        )
        .get();
      if (def === null || def.sql.includes("'retro'")) return;
      const widened = def.sql.replace("'operator')", "'operator', 'retro')");
      if (widened === def.sql) throw new Error("sessions role CHECK not found");
      const indexes = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND sql IS NOT NULL",
        )
        .all();
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(sessions)")
        .all()
        .map((c) => `"${c.name}"`)
        .join(", ");
      db.run(widened.replace(/CREATE TABLE\s+"?sessions"?/i, "CREATE TABLE sessions_v116"));
      db.run(
        `INSERT INTO sessions_v116 (rowid, ${columns}) SELECT rowid, ${columns} FROM sessions`,
      );
      db.run("DROP TABLE sessions");
      db.run("ALTER TABLE sessions_v116 RENAME TO sessions");
      for (const i of indexes) db.run(i.sql);
    },
  },
  {
    // The class a session's send to em names (`--kind owner-decision`); null on every other row.
    version: 117,
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(messages)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "message_class"))
        return;
      db.run("ALTER TABLE messages ADD COLUMN message_class TEXT");
    },
  },
  {
    // The condition a wait states with `devd waiting --until`; null on a plain wait.
    version: 118,
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(sessions)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "wait_until"))
        return;
      db.run("ALTER TABLE sessions ADD COLUMN wait_until TEXT");
    },
  },
  {
    // The id of the conversation a session runs after a context-limit restart; null: `session_id`.
    version: 119,
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(sessions)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "conversation_id"))
        return;
      db.run("ALTER TABLE sessions ADD COLUMN conversation_id TEXT");
    },
  },
  {
    // A verifier has its own name `ver:<card>`: every verifier row, gone ones too, is renamed, and
    // the live-name index is `(name)` again, so no two live sessions share a name.
    version: 120,
    sql: `UPDATE sessions SET name = 'ver:' || card_id
      WHERE verifier = 1 AND card_id IS NOT NULL AND name = 'eng:' || card_id;
    DROP INDEX IF EXISTS sessions_live_name;
    CREATE UNIQUE INDEX sessions_live_name ON sessions (name) WHERE status <> 'gone';`,
  },
  {
    // A finding of the retro is a gap row of kind `pattern`; this column holds its JSON: the
    // cause, the pattern shapes it joins, the cost at filing per unit and the proposed fix.
    version: 121,
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(gaps)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "finding")) return;
      db.run("ALTER TABLE gaps ADD COLUMN finding TEXT");
    },
  },
  {
    // An ask carries its kind, default text, deadline, applied time, idempotency key and
    // owner. The hook adds each column only when it is missing, and copies the owner asks'
    // defaults out of `owner_ask_defaults` (left in place, unread).
    version: 122,
    sql: "SELECT 1",
    after: (db) => {
      const has = new Set(
        db
          .query<{ name: string }, []>("PRAGMA table_info(messages)")
          .all()
          .map((c) => c.name),
      );
      const columns: readonly (readonly [string, string])[] = [
        ["ask_kind", "TEXT"],
        ["default_text", "TEXT"],
        ["deadline_at", "INTEGER"],
        ["applied_at", "INTEGER"],
        ["idempotency_key", "TEXT"],
        ["owner", "TEXT"],
      ];
      for (const [name, type] of columns)
        if (!has.has(name)) db.run(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
      db.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS messages_ask_key ON messages (from_addr, idempotency_key)
           WHERE idempotency_key IS NOT NULL`,
      );
      const old = db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_ask_defaults'",
        )
        .get();
      if (old === null) return;
      db.run(
        `UPDATE messages SET
           ask_kind = 'owner-decision', owner = 'owner',
           default_text = (SELECT d.default_text FROM owner_ask_defaults d WHERE d.message_id = messages.id),
           deadline_at = (SELECT d.deadline_at FROM owner_ask_defaults d WHERE d.message_id = messages.id),
           applied_at = (SELECT d.resolved_at FROM owner_ask_defaults d
                         WHERE d.message_id = messages.id
                           AND EXISTS (SELECT 1 FROM messages r
                                       WHERE r.reply_to = d.message_id
                                         AND r.message_kind = 'owner-ask-default'))
         WHERE id IN (SELECT message_id FROM owner_ask_defaults) AND ask_kind IS NULL`,
      );
    },
  },
  {
    // One blocker of a card: who owns it, its cause and remedy, the check that closes it, its
    // deadline and what was delivered. One open blocker for each card and cause.
    version: 123,
    sql: `CREATE TABLE IF NOT EXISTS blockers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card TEXT NOT NULL,
      project TEXT NOT NULL,
      owner TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'waiting-em', 'closed')),
      cause TEXT NOT NULL,
      detail TEXT NOT NULL,
      remedy_kind TEXT NOT NULL CHECK (remedy_kind IN ('self', 'card-edit', 'config', 'none')),
      remedy TEXT NOT NULL,
      recheck TEXT NOT NULL,
      stage TEXT,
      opened_at INTEGER NOT NULL,
      deadline_at INTEGER,
      tl_deliveries INTEGER NOT NULL DEFAULT 0,
      em_deliveries INTEGER NOT NULL DEFAULT 0,
      misses INTEGER NOT NULL DEFAULT 0,
      closed_at INTEGER,
      closing_fact TEXT,
      closing_kind TEXT,
      fixture INTEGER NOT NULL DEFAULT 0,
      comment_id TEXT,
      answer TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS blockers_open_cause
      ON blockers (card, cause) WHERE state <> 'closed';
    CREATE TABLE IF NOT EXISTS card_failures (
      pass_key TEXT NOT NULL,
      card TEXT NOT NULL,
      stage TEXT NOT NULL,
      streak INTEGER NOT NULL,
      error TEXT NOT NULL,
      seen INTEGER NOT NULL,
      PRIMARY KEY (card, stage)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pass_seq (
      pass_key TEXT PRIMARY KEY,
      seq INTEGER NOT NULL
    ) STRICT;`,
  },
  {
    // A wake row also holds how many messages the same read found pending, so a turn with a
    // held message differs from a turn with nothing pending.
    version: 124,
    sql: "SELECT 1",
    after: (db) => {
      const has = db.query("PRAGMA table_info(tl_wakes)").all();
      if (has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "pending")) return;
      db.run("ALTER TABLE tl_wakes ADD COLUMN pending INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // The spec-round cap that the owner set for one card. It wins over `spec.rounds`.
    version: 125,
    sql: `CREATE TABLE IF NOT EXISTS card_spec_rounds (
      card_id TEXT PRIMARY KEY,
      rounds INTEGER NOT NULL CHECK (rounds >= 1)
    ) STRICT;`,
  },
  {
    // `events_kind_key` was an expression index on `json_extract`. Its entries came from the JSON
    // functions of the SQLite build that wrote the row, so a writer of another build left rows
    // without an entry. `ev_key` is a plain column that `appendEvent` fills, and the index is
    // on its value, so no build evaluates a JSON function to keep the index.
    version: 126,
    sql: "SELECT 1",
    after: (db) => {
      db.run("DROP INDEX IF EXISTS events_kind_key");
      const has = db.query("PRAGMA table_info(events)").all();
      if (!has.some((c) => z.looseObject({ name: z.string() }).parse(c).name === "ev_key"))
        db.run("ALTER TABLE events ADD COLUMN ev_key TEXT");
      db.run(`UPDATE events SET ev_key = json_extract(data, '$.key')
        WHERE ev_key IS NULL AND json_valid(data) AND json_type(data, '$.key') = 'text'`);
    },
    indexes: [
      {
        name: "events_kind_key",
        sql: "CREATE INDEX IF NOT EXISTS events_kind_key ON events (kind, ev_key)",
      },
    ],
  },
  {
    // A card's identity is its workspace plus its tracker id (`<namespace>_<id>`), in every
    // stored value that names a card. `tracker_cards` keeps the bare `linear_id`.
    version: 127,
    sql: "SELECT 1",
    after: (db, now, ctx) => {
      // `Store.openAt` always gives a world (an empty one without a config). A bare
      // `Store.open`, which only tests use, gives none and keeps the card ids it finds.
      if (ctx?.world !== undefined) migrateCardKeys(db, ctx.world, VERSION, now);
    },
  },
  {
    // The lease of an ask worker: who holds the ask, until when, and how many claims it had.
    version: 128,
    sql: "SELECT 1",
    after: (db) => {
      const has = new Set(
        db
          .query<{ name: string }, []>("PRAGMA table_info(messages)")
          .all()
          .map((c) => c.name),
      );
      if (!has.has("lease_owner")) db.run("ALTER TABLE messages ADD COLUMN lease_owner TEXT");
      if (!has.has("lease_until")) db.run("ALTER TABLE messages ADD COLUMN lease_until INTEGER");
      if (!has.has("attempts"))
        db.run("ALTER TABLE messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // A card's criteria as typed records, stored with the card text. `criteria_error` is null
    // when the criteria validate, else the reason. Every stored text is read again.
    version: 129,
    sql: `CREATE TABLE IF NOT EXISTS card_criteria (
      card_id TEXT NOT NULL,
      connection TEXT NOT NULL,
      n INTEGER NOT NULL,
      kind TEXT NOT NULL,
      actor TEXT,
      host TEXT,
      repo TEXT,
      tools TEXT NOT NULL,
      run TEXT NOT NULL,
      output TEXT,
      assert TEXT NOT NULL,
      PRIMARY KEY (card_id, connection, n)
    ) STRICT;`,
    after: (db) => {
      const has = z
        .array(z.looseObject({ name: z.string() }))
        .parse(db.query("PRAGMA table_info(card_texts)").all());
      // An open on a database that already has the column (a reset `user_version`) adds nothing.
      if (!has.some((c) => c.name === "criteria_error"))
        db.run("ALTER TABLE card_texts ADD COLUMN criteria_error TEXT");
      const texts = z
        .array(
          z.strictObject({ card_id: z.string(), connection: z.string(), description: z.string() }),
        )
        .parse(db.query("SELECT card_id, connection, description FROM card_texts").all());
      for (const t of texts) writeCriteria(db, t.card_id, t.connection, t.description);
    },
  },
  {
    // The tick's cache of card reads: the card as the tracker returned it (JSON), its tracker
    // update time and the time of the read. `tick_card_sync` holds, per connection, the time of
    // the last successful change query and of the last full sweep.
    version: 130,
    sql: `CREATE TABLE IF NOT EXISTS tick_card_cache (
      connection TEXT NOT NULL,
      card_id TEXT NOT NULL,
      detail TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      read_at INTEGER NOT NULL,
      PRIMARY KEY (connection, card_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS tick_card_sync (
      connection TEXT PRIMARY KEY,
      cursor INTEGER,
      swept_at INTEGER
    ) STRICT;`,
  },
  {
    // Counts of consecutive failed passes per tick step and scope, and the hold of a step that
    // failed too often. `state` is open (counting), held or released.
    version: 131,
    sql: `CREATE TABLE IF NOT EXISTS tick_step_holds (
      step TEXT NOT NULL,
      scope TEXT NOT NULL,
      failures INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'held', 'released')),
      held_at INTEGER,
      last_error TEXT,
      PRIMARY KEY (step, scope)
    ) STRICT;`,
  },
  {
    // `messages.close_reason` holds only the values of CLOSE_REASONS. A row with another text
    // is closed (the text shows it) and becomes `settled`; each change is an event. The
    // triggers make raw SQL meet the same check.
    version: 132,
    sql: "SELECT 1;",
    after: (db, now) => {
      // A database whose `user_version` was reset can lack the column; the older migration adds it.
      const cols = z
        .array(z.looseObject({ name: z.string() }))
        .parse(db.query("PRAGMA table_info(messages)").all());
      if (!cols.some((c) => c.name === "close_reason"))
        db.run("ALTER TABLE messages ADD COLUMN close_reason TEXT");
      const list = CLOSE_REASONS.map((r) => `'${r}'`).join(", ");
      const bad = z.array(z.strictObject({ id: z.number().int(), close_reason: z.string() })).parse(
        db
          .query(
            `SELECT id, close_reason FROM messages
               WHERE close_reason IS NOT NULL AND close_reason NOT IN (${list}) ORDER BY id`,
          )
          .all(),
      );
      const fix = db.query("UPDATE messages SET close_reason = 'settled' WHERE id = $id");
      const note = db.query("INSERT INTO events (at, kind, data) VALUES ($at, $kind, $data)");
      for (const b of bad) {
        fix.run({ id: b.id });
        note.run({
          at: now,
          kind: "message.close-reason-normalised",
          data: JSON.stringify({ id: b.id, old: b.close_reason }),
        });
      }
      const triggers: [string, string][] = [
        ["messages_close_reason_insert", "INSERT"],
        ["messages_close_reason_update", "UPDATE OF close_reason"],
      ];
      for (const [name, on] of triggers)
        db.run(`CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${on} ON messages
          WHEN NEW.close_reason IS NOT NULL AND NEW.close_reason NOT IN (${list})
          BEGIN SELECT RAISE(ABORT, 'close_reason is not one of the five values'); END`);
    },
  },
  {
    // The red-base incident: one row per (repo, failing check), open while the check fails on
    // the newest commit of origin/main it was run on. `base_check` holds the one stored answer
    // of a check on a commit: whether it failed there.
    version: 133,
    sql: `CREATE TABLE IF NOT EXISTS base_red (
      repo TEXT NOT NULL,
      base_commit TEXT NOT NULL,
      check_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'released')),
      first_seen_at INTEGER NOT NULL,
      released_at INTEGER,
      released_by TEXT,
      evidence TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (repo, check_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS base_check (
      repo TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      check_id TEXT NOT NULL,
      failed INTEGER NOT NULL CHECK (failed IN (0, 1)),
      run_at INTEGER NOT NULL,
      PRIMARY KEY (repo, commit_sha, check_id)
    ) STRICT;`,
  },
  {
    // The time of the last audit of the tick's card cache, per connection.
    version: 134,
    sql: "SELECT 1;",
    after: (db) => {
      const has = z
        .array(z.looseObject({ name: z.string() }))
        .parse(db.query("PRAGMA table_info(tick_card_sync)").all());
      // An open on a database that already has the column (a reset `user_version`) adds nothing.
      if (!has.some((c) => c.name === "audit_at"))
        db.run("ALTER TABLE tick_card_sync ADD COLUMN audit_at INTEGER");
    },
  },
  {
    // The two-level card state, first slice: the spec gate. One row per card holds the text
    // revision and the revision that passed the spec review; `state_log` holds each change.
    version: 135,
    sql: CARD_STATE_SQL,
    after: (db, now) => backfillCardState(db, now),
  },
  {
    // The approved design: each distinct content once, and the version a review or a
    // verdict used. Reads are strict, so both columns are nullable.
    version: 136,
    // Older tests rewind `user_version` and open again, so each step may run on a store that
    // has it: the table is created if missing and a column is added only when it is missing.
    sql: `CREATE TABLE IF NOT EXISTS design_snapshots (
  sha256 TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  at INTEGER NOT NULL
)`,
    after: (db) => {
      for (const table of ["spec_reviews", "pmv_verdicts"]) {
        const columns = db
          .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
          .all()
          .map((c) => c.name);
        if (columns.length === 0) continue;
        for (const column of ["design_sha256", "design_updated_at"]) {
          if (!columns.includes(column)) db.run(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
      }
    },
  },
  {
    // Landed card state, first slice: `verifying` from the landing to the post-merge verdict, and
    // the one post-merge verification task of each landing. `advanceCardState` is the only writer.
    // A reset `user_version` runs this again, so each statement is created if missing.
    version: 137,
    sql: LANDING_STATE_SQL,
  },
  {
    // The stored state of a session, in two levels, and the counter of its moves. The fill runs
    // once, from the old columns; `moveSession` is the only writer afterwards. A reset
    // `user_version` runs this again, so a column is added only when it is missing.
    version: 138,
    sql: "SELECT 1",
    after: (db) => {
      const have = new Set(
        z
          .array(z.looseObject({ name: z.string() }))
          .parse(db.query("PRAGMA table_info(sessions)").all())
          .map((c) => c.name),
      );
      const fresh = !have.has("state");
      if (!have.has("state"))
        db.run(
          "ALTER TABLE sessions ADD COLUMN state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'stopped', 'ended'))",
        );
      if (!have.has("substate"))
        db.run("ALTER TABLE sessions ADD COLUMN substate TEXT NOT NULL DEFAULT 'active'");
      if (!have.has("seq"))
        db.run("ALTER TABLE sessions ADD COLUMN seq INTEGER NOT NULL DEFAULT 1");
      if (fresh) db.run(FILL_PLACE_SQL);
    },
  },
  {
    // The `sessions` exit_reason CHECK accepts `ended`: the process ended after the normal end
    // of its last turn. The table is rebuilt from its own stored definition, so every column
    // added since migration 66 is kept; every row and index stays. On a table that already
    // accepts `ended` it does nothing.
    version: 139,
    sql: "SELECT 1",
    after: (db) => {
      const def = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
        )
        .get();
      if (def === null || def.sql.includes("'idle', 'ended')")) return;
      const widened = def.sql.replace("'blocked', 'idle')", "'blocked', 'idle', 'ended')");
      if (widened === def.sql) throw new Error("sessions exit_reason CHECK not found");
      const indexes = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND sql IS NOT NULL",
        )
        .all();
      const columns = db
        .query<{ name: string }, []>("PRAGMA table_info(sessions)")
        .all()
        .map((c) => `"${c.name}"`)
        .join(", ");
      db.run(widened.replace(/CREATE TABLE\s+"?sessions"?/i, "CREATE TABLE sessions_v139"));
      db.run(
        `INSERT INTO sessions_v139 (rowid, ${columns}) SELECT rowid, ${columns} FROM sessions`,
      );
      db.run("DROP TABLE sessions");
      db.run("ALTER TABLE sessions_v139 RENAME TO sessions");
      for (const i of indexes) db.run(i.sql);
    },
  },
  {
    // A row that migration 138 placed as ended was never moved by `moveSession`, so it has no
    // `session.moved` event. It gets one here, once: from the old columns to its place. A row that
    // already has one is left, so a reset `user_version` writes no second event.
    version: 140,
    sql: "SELECT 1",
    after: (db) => {
      db.run(
        `INSERT INTO events (at, kind, data)
         SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000, 'session.moved',
                json_object('session', s.session_id, 'name', s.name, 'card', s.card_id,
                            'from', 'legacy', 'to', s.state || '/' || s.substate,
                            'cause', 'migration')
           FROM sessions s
          WHERE s.state = 'ended'
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.kind = 'session.moved'
                              AND json_extract(e.data, '$.session') = s.session_id)`,
      );
    },
  },
  {
    // devd's own card stage and, apart from it, what the tracker was told and what it showed.
    // `setCardStage` is the only writer of `card_stage`; the tracker read and the projection write
    // `card_tracker`. The tables start from the newest `card.moved` of each card.
    version: 141,
    sql: CARD_STAGE_SQL,
    after: (db, _now, ctx) => backfillCardStage(db, ctx),
  },
  {
    // The stored state of a blocker in two levels (`state` open or closed; `substate` open,
    // overdue, answered or closed), its sequence and its kind. The old state `waiting-em` becomes
    // open with the holder `em` (answered when an answer is stored). An open row with no deadline
    // gets one from its holder. The `misses` column is gone. The table is rebuilt once; a reset
    // `user_version` finds the column `substate` and does nothing.
    version: 142,
    sql: "SELECT 1",
    after: (db, now) => {
      const have = db
        .query<{ name: string }, []>("PRAGMA table_info(blockers)")
        .all()
        .map((c) => c.name);
      if (have.includes("substate")) return;
      db.run(`CREATE TABLE blockers_v142 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card TEXT NOT NULL,
        project TEXT NOT NULL,
        owner TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
        substate TEXT NOT NULL CHECK (substate IN ('open', 'overdue', 'answered', 'closed')),
        seq INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL DEFAULT 'card' CHECK (kind IN ('card', 'need', 'ask')),
        cause TEXT NOT NULL,
        detail TEXT NOT NULL,
        remedy_kind TEXT NOT NULL CHECK (remedy_kind IN ('self', 'card-edit', 'config', 'none')),
        remedy TEXT NOT NULL,
        recheck TEXT NOT NULL,
        stage TEXT,
        opened_at INTEGER NOT NULL,
        deadline_at INTEGER,
        tl_deliveries INTEGER NOT NULL DEFAULT 0,
        em_deliveries INTEGER NOT NULL DEFAULT 0,
        closed_at INTEGER,
        closing_fact TEXT,
        closing_kind TEXT,
        fixture INTEGER NOT NULL DEFAULT 0,
        comment_id TEXT,
        answer TEXT,
        CHECK ((state = 'open' AND substate <> 'closed' AND deadline_at IS NOT NULL)
            OR (state = 'closed' AND substate = 'closed'))
      ) STRICT`);
      db.query(
        `INSERT INTO blockers_v142 (id, card, project, owner, state, substate, seq, kind, cause,
           detail, remedy_kind, remedy, recheck, stage, opened_at, deadline_at, tl_deliveries,
           em_deliveries, closed_at, closing_fact, closing_kind, fixture, comment_id, answer)
         SELECT id, card, project,
                CASE WHEN state = 'waiting-em' THEN 'em' ELSE owner END,
                CASE WHEN state = 'closed' THEN 'closed' ELSE 'open' END,
                CASE WHEN state = 'closed' THEN 'closed'
                     WHEN state = 'waiting-em' AND answer IS NOT NULL THEN 'answered'
                     ELSE 'open' END,
                1, 'card', cause, detail, remedy_kind, remedy,
                CASE WHEN json_valid(recheck) AND json_extract(recheck, '$.kind') IS NOT NULL
                          AND json_extract(recheck, '$.kind') <> 'stage'
                     THEN recheck ELSE '{"kind":"holder-answer"}' END,
                stage, opened_at,
                CASE WHEN state = 'closed' THEN NULL
                     ELSE COALESCE(deadline_at,
                       $now + CASE WHEN state = 'waiting-em' OR owner = 'em'
                                   THEN 86400000 ELSE 1800000 END) END,
                tl_deliveries, em_deliveries, closed_at, closing_fact, closing_kind, fixture,
                comment_id, answer
           FROM blockers`,
      ).run({ now });
      db.run("DROP TABLE blockers");
      db.run("ALTER TABLE blockers_v142 RENAME TO blockers");
      // A recheck that the shared schema cannot read becomes the one that needs no fact.
      for (const r of db
        .query<{ id: number; recheck: string }, []>("SELECT id, recheck FROM blockers")
        .all())
        if (!blockerCheckReadable(r.recheck))
          db.query("UPDATE blockers SET recheck = $check WHERE id = $id").run({
            id: r.id,
            check: '{"kind":"holder-answer"}',
          });
      db.run(
        "CREATE UNIQUE INDEX IF NOT EXISTS blockers_open_cause ON blockers (card, cause) WHERE state <> 'closed'",
      );
    },
  },
  {
    // The backlog becomes a stage of its own. The `card_stage` CHECK list gains `backlog` (the
    // table is rebuilt once; a table that already lists it is left). A `todo` card that the
    // tracker was last sent to the backlog becomes `backlog`. No event is recorded; `seq` and
    // `set_at` stay. A second run finds no such row.
    version: 143,
    sql: "SELECT 1",
    after: (db) => {
      const have = db
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'card_stage'")
        .get();
      if (have !== null && !have.sql.includes("'backlog'")) {
        db.run(`CREATE TABLE card_stage_v143 (
          card TEXT PRIMARY KEY,
          stage TEXT NOT NULL CHECK (stage IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
          seq INTEGER NOT NULL CHECK (seq >= 1),
          set_at INTEGER NOT NULL
        ) STRICT`);
        db.run("INSERT INTO card_stage_v143 SELECT card, stage, seq, set_at FROM card_stage");
        db.run("DROP TABLE card_stage");
        db.run("ALTER TABLE card_stage_v143 RENAME TO card_stage");
      }
      db.run(
        `UPDATE card_stage SET stage = 'backlog'
          WHERE stage = 'todo'
            AND card IN (SELECT card FROM card_tracker WHERE written_stage = 'backlog')`,
      );
    },
  },
  {
    // The card-key migration rewrote the card field of event data and left the cached folds, which
    // key their state by that field, in the old form. Every fold row is dropped; the next read
    // rebuilds each fold from the events. A second run finds no row.
    version: 144,
    sql: "SELECT 1",
    after: (db) => resetFolds(db),
  },
  {
    // The old purview table. It is created and then ignored.
    version: 145,
    sql: PURVIEW_SQL,
  },
  {
    // What the tracker said about a cached card, as JSON: its project, milestone and labels. The
    // readers decide the scope of a card from it; a write never does. A row from before is null,
    // which is out of scope until the card is read again.
    version: 146,
    sql: "SELECT 1",
    after: (db) => addColumnIfMissing(db, "tracker_cards", "item", "TEXT"),
  },
  {
    // A tracker card from before the namespaced keys can have a bare row (`ABC-69`) and a
    // namespaced one (`ws_ABC-69`) in `card_stage` and `card_tracker`. Each bare row whose twin
    // has a stage row is joined into the twin: the twin keeps its stage, `written_stage` is set
    // to it and the drift is cleared, so the tracker is never written for the join. One
    // `store.stage-rows-joined` event names each card. A second run finds no bare row to join.
    version: 147,
    sql: "SELECT 1",
    after: (db, now) => joinStageRows(db, now),
  },
  {
    // The closed cards of a connection, as the tick's change query keeps them (one JSON card
    // per row). `tick_card_sync.closed_key` names the closed states the list was built for; it is
    // null while the list is not complete.
    version: 148,
    sql: `CREATE TABLE IF NOT EXISTS tick_closed_cards (
      connection TEXT NOT NULL,
      card_id TEXT NOT NULL,
      card TEXT NOT NULL,
      PRIMARY KEY (connection, card_id)
    ) STRICT;`,
    after: (db) => addColumnIfMissing(db, "tick_card_sync", "closed_key", "TEXT"),
  },
  {
    // The time of the last idle look at a machine that answered busy. The sweep makes no new idle
    // look for a short pause after it. Null means no pause; an existing row stays null.
    version: 149,
    sql: "SELECT 1",
    after: (db) => addColumnIfMissing(db, "machine_power", "busy_at", "INTEGER"),
  },
  {
    // How many checks the last CI read of a pushed commit found. Null: a failed read, or a read
    // stored before this column. The rule for a repo without checks reads it.
    version: 150,
    sql: "SELECT 1",
    after: (db) => addColumnIfMissing(db, "ci_reads", "checks", "INTEGER"),
  },
  {
    // A stored key `unresolved_<id>` whose id now has one workspace gets that workspace's key.
    // Migration 127 wrote it when it found no evidence for the id.
    version: 151,
    sql: "SELECT 1",
    after: (db, _now, ctx) => {
      if (ctx?.world !== undefined) resolveUnresolvedKeys(db, ctx.world);
    },
  },
];

/**
 * Joins each bare `card_stage` row into its namespaced twin (migration 147; the poll runs it again
 * for a pair that appears later). Returns the joined cards.
 */
function joinStageRows(db: Database, now: number): string[] {
  const pairs = db
    .query<{ bare: string; twin: string; stage: string }, []>(
      `SELECT b.card AS bare, n.card AS twin, n.stage AS stage
         FROM card_stage b
         JOIN card_stage n
           ON n.card != b.card
          AND substr(n.card, -length(b.card) - 1) = '_' || b.card
          AND substr(n.card, 1, 11) != 'unresolved_'
        WHERE instr(b.card, '_') = 0
        ORDER BY b.card, n.set_at DESC, n.card`,
    )
    .all();
  const done = new Set<string>();
  const joined: string[] = [];
  for (const { bare, twin, stage } of pairs) {
    if (done.has(bare)) continue;
    done.add(bare);
    db.query("DELETE FROM card_stage WHERE card = $bare").run({ bare });
    db.query("DELETE FROM card_tracker WHERE card = $bare").run({ bare });
    db.query(
      `INSERT INTO card_tracker (card, written_stage, drift, drift_since) VALUES ($twin, $stage, 0, NULL)
       ON CONFLICT (card) DO UPDATE SET written_stage = excluded.written_stage, drift = 0, drift_since = NULL`,
    ).run({ twin, stage });
    db.query(
      "INSERT INTO events (at, kind, data) VALUES ($at, 'store.stage-rows-joined', $data)",
    ).run({
      at: now,
      data: JSON.stringify({ card: twin, bare, stage }),
    });
    joined.push(twin);
  }
  return joined;
}

/** The design a verifier start used: its version, and whether the first message holds the section list. */
type DesignStart = {
  readonly sha256: string;
  readonly updated_at: string;
  readonly in_message: boolean;
};

/** Reads the criteria of a card text and replaces the stored rows and reason of that card text. */
function writeCriteria(db: Database, card: string, connection: string, description: string): void {
  const read = readCriteria(description);
  db.query("DELETE FROM card_criteria WHERE card_id = $card AND connection = $connection").run({
    card,
    connection,
  });
  if (read.ok) {
    for (const { n, kind, actor, host, repo, tools, run, output, assert: said } of read.value)
      db.query(
        `INSERT INTO card_criteria (card_id, connection, n, kind, actor, host, repo, tools, run, output, assert)
         VALUES ($card, $connection, $n, $kind, $actor, $host, $repo, $tools, $run, $output, $assert)`,
      ).run({
        card,
        connection,
        n,
        kind,
        actor,
        host,
        repo,
        tools: JSON.stringify(tools),
        run: JSON.stringify(run),
        output,
        assert: said,
      });
  }
  db.query(
    "UPDATE card_texts SET criteria_error = $error WHERE card_id = $card AND connection = $connection",
  ).run({
    card,
    connection,
    error: read.ok ? null : describeCriteriaError(read.error),
  });
}

const CRITERIA_ROW = z.strictObject({
  n: z.number().int(),
  kind: z.enum(CRITERION_KINDS),
  actor: z.string().nullable(),
  host: z.string().nullable(),
  repo: z.string().nullable(),
  tools: z.string().transform((v) => z.array(z.string()).parse(JSON.parse(v))),
  run: z.string().transform((v) => z.array(z.string()).parse(JSON.parse(v))),
  output: z.string().nullable(),
  assert: z.string(),
});

/** The columns of a card text row; `criteria_error` is read through `criteriaOf`. */
const CARD_TEXT_COLUMNS = "card_id, connection, title, description, saved_at";

/** What one symptom query run gave: its output, its error text, its exit code, and a kill. */
export type SymptomDone = {
  readonly out: string;
  readonly errText: string;
  readonly code: number | null;
  readonly killed: boolean;
};
export type SymptomExec = (
  path: string,
  query: string,
  now: number,
  limitMs: number,
) => Promise<SymptomDone>;

/** Runs the query in a child bun process on a read-only connection; SIGKILL at `limitMs`. */
const spawnSymptom: SymptomExec = async (path, query, now, limitMs) => {
  const script =
    'const {Database}=require("bun:sqlite");' +
    "const db=new Database(process.env.SYMPTOM_DB,{readonly:true});" +
    "const rows=db.query(process.env.SYMPTOM_QUERY).all({$now:Number(process.env.SYMPTOM_NOW)});" +
    "process.stdout.write(JSON.stringify(rows.map(r=>Object.values(r))));";
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      PATH: process.env.PATH ?? "",
      BUN_BE_BUN: "1",
      SYMPTOM_DB: path,
      SYMPTOM_QUERY: query,
      SYMPTOM_NOW: String(now),
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: limitMs,
    killSignal: "SIGKILL",
  });
  const [out, errText, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, errText, code, killed: child.signalCode !== null };
};

/** The part of the loaded config that a store needs: its path and the operator split. */
export type StoreConfig = {
  readonly db_path?: string | undefined;
  readonly machines?: unknown;
  readonly hq?: unknown;
  readonly operator?: { readonly enabled?: boolean | undefined } | undefined;
  readonly connections?: NamespaceConfig["connections"];
  readonly projects?:
    | Readonly<
        Record<
          string,
          {
            readonly connection?: string | undefined;
            readonly teams?: readonly string[] | undefined;
            readonly owns?: Owns | undefined;
          }
        >
      >
    | undefined;
};

/** The size of a session's port range, the first range and how long a new range is held. */
export const PORT_RANGE = 100;
const PORT_FIRST = 20000;
const PORT_HOLD_MS = 10 * 60 * 1000;
/** The key prefix of a clone gate's port row: it is no card id. */
export const GATE_KEY_PREFIX = "gate:";
/** A gate row that was never released (a crash) stops holding its range after this long. */
const GATE_HOLD_MS = 60 * 60 * 1000;
const PORT_LAST = 65_535;

/**
 * The events that are progress of an Engineer. An event with a `session` names its session;
 * the others name a `card`, whose running Engineer made the progress. A nudge or a stall
 * alert is not in this list.
 */
const PROGRESS_KINDS: ReadonlySet<string> = new Set([
  "ship.pushed",
  "ship.call",
  "review.call",
  "review.verdict",
  "verify.failed",
  "verify.released",
  "card.done",
  "card.blocked",
  "ask.sent",
  "proof.posted",
  "card.commented",
  "session.activity-seen",
]);

/**
 * Creates the store file for its owner alone when it is missing, and closes an older file
 * that others can read. A file of another user stays as it is.
 */
function closeToOthers(path: string): void {
  // A store with no file has nothing to create: a file named like it would be left behind.
  if (path === ":memory:") return;
  // Only a missing file is opened outside SQLite, with an exclusive create that fails on an
  // existing file: closing a descriptor of an existing store file drops every SQLite lock
  // this process holds on it (see sqliteVersion).
  try {
    writeFileSync(path, "", { mode: 0o600, flag: "wx" });
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
  }
  if ((statSync(path).mode & 0o077) === 0) return;
  try {
    chmodSync(path, 0o600);
  } catch {
    // Opening must not fail for this.
  }
}

/**
 * The tick audit's stall record of a session: its pane hash, when that hash was first seen (or
 * last restarted), whether the last read failed, and when a pass last saw the busy line.
 */
export type AuditStall = {
  readonly paneHash: string;
  readonly since: number;
  readonly readFailed: boolean;
  readonly busyAt: number | null;
};

/** One row of `owner_prompts`. */
export const OwnerPromptRow = z.strictObject({
  id: z.number().int().positive(),
  uid: z.string(),
  at: z.number().int().nonnegative(),
  session_id: z.string(),
  role: z.string(),
  project: z.string(),
  card_id: z.string().nullable(),
  text: z.string(),
  truncated: z.number().int(),
  context_kind: z.string(),
  context_ref: z.number().int().nullable(),
  context_text: z.string(),
});
export type OwnerPromptRow = z.infer<typeof OwnerPromptRow>;

/** What HQ does with the text of an owner prompt. */
export type OwnerPromptPolicy = { readonly capture: boolean; readonly retention_days: number };

/** What HQ did with an owner prompt: stored it, or kept only the event. */
export type OwnerPromptStatus = "stored" | "off" | "zero-retention";

function ownerPromptStatus(policy: OwnerPromptPolicy): OwnerPromptStatus {
  if (!policy.capture) return "off";
  return policy.retention_days === 0 ? "zero-retention" : "stored";
}

/** The most bytes of an owner prompt, or of its context, that are stored. */
const OWNER_PROMPT_CUT = 16_384;

/** The longest prefix of `text` that is valid UTF-8 and at most `max` bytes. */
function cutUtf8(text: string, max: number): { readonly text: string; readonly cut: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return { text, cut: false };
  let end = max;
  while (end > 0 && (bytes[end] ?? 0) >> 6 === 0b10) end--;
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), cut: true };
}

/** The first wait after a refused resume, and the longest one, in ms. */
const RESUME_BACKOFF_FIRST_MS = 60_000;
const RESUME_BACKOFF_MAX_MS = 30 * 60_000;
const REPAIR_BACKOFF_FIRST_MS = 30 * 60_000;
const REPAIR_BACKOFF_MAX_MS = 6 * 3_600_000;

/** How far the tick went with a TL or EM stuck on a permission prompt. */
export type PromptNudge = {
  /** Hash of the pane's last lines at the last action; null until a read after it succeeds. */
  readonly watermark: string | null;
  readonly state: "none" | "escaped" | "resent";
  readonly told: boolean;
  readonly resendSkipped: boolean;
  /** The resend text is typed into the prompt and its Enter is not sent yet. */
  readonly typed: boolean;
};

export type ResumeBackoff = {
  readonly refusals: number;
  readonly reason: string;
  readonly until: number;
};

/** Verdicts per card before `devd ship` rebased it. `devd review raise-cap` adds more. */
export const FIX_ROUND_CAP = 9;
/** Verdicts per card after `devd ship` rebased it. `devd review raise-cap` adds more. */
export const REBASE_REVIEW_CAP = 10;
/** Rounds one `devd review raise-cap` adds. */
export const RAISE_STEP = 3;
/** No budget's cap goes above this many rounds in all. */
export const HARD_CAP = 30;

/** Which count a verdict uses: a fix round, or a rebase-review round. */
export type CountedBudget = "normal" | "rebase";

/** The cap of one budget: the base, the poll's one round and what `raise-cap` added. */
export function capOf(
  budget: CountedBudget,
  b: Pick<ReviewBudget, "cap_raised_at" | "cap_extra" | "rebase_cap_extra">,
): number {
  const cap =
    budget === "rebase"
      ? REBASE_REVIEW_CAP + b.rebase_cap_extra
      : FIX_ROUND_CAP + (b.cap_raised_at === null ? 0 : 1) + b.cap_extra;
  // A database from before the limit may hold more extra rounds than it allows now.
  return Math.min(cap, HARD_CAP);
}

/** The budget a raise extends: the fix rounds, or the rebase-review rounds. */
export type RaisedBudget = "fix" | "rebase";
export type CapRaise = { readonly applied: number; readonly cap: number };

/** The advisory quality score of one landed card; the scores are null when the judge failed. */
export const QualityScoreRow = z.strictObject({
  card_id: z.string(),
  scope: z.number().int().min(1).max(5).nullable(),
  simplicity: z.number().int().min(1).max(5).nullable(),
  test_quality: z.number().int().min(1).max(5).nullable(),
  scope_reason: z.string().nullable(),
  simplicity_reason: z.string().nullable(),
  test_quality_reason: z.string().nullable(),
  error: z.string().nullable(),
  judge_model: z.string(),
  rubric_version: z.string(),
  at: z.number().int(),
});
export type QualityScoreRow = z.infer<typeof QualityScoreRow>;

/**
 * The call of the reviewer that gave a verdict: its tool, model, model version and the input and
 * output tokens of the call. The version and the counts are null when the reply gave none.
 */
export const ReviewCall = z.strictObject({
  tool: z.string().min(1),
  model: z.string().min(1),
  model_version: z.string().min(1).nullable(),
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
});
export type ReviewCall = z.infer<typeof ReviewCall>;

/** The stored columns of a review call; a row from before they existed holds null. */
const ReviewCallColumns = {
  review_tool: z.string().nullish(),
  review_model: z.string().nullish(),
  review_model_version: z.string().nullish(),
  review_input_tokens: z.number().int().nullish(),
  review_output_tokens: z.number().int().nullish(),
};

/** The design version a review or a verdict used; null when none was read. */
const DesignColumns = {
  design_sha256: z.string().nullish(),
  design_updated_at: z.string().nullish(),
};

/** One stored content of the approved design. */
export const DesignSnapshotRow = z.strictObject({
  sha256: z.string(),
  doc_id: z.string(),
  updated_at: z.string(),
  title: z.string(),
  content: z.string(),
  at: z.number().int(),
});
export type DesignSnapshotRow = z.infer<typeof DesignSnapshotRow>;

/** The bound values of the review call columns for a row written with `call`. */
function callValues(call: ReviewCall | null | undefined) {
  return {
    review_tool: call?.tool ?? null,
    review_model: call?.model ?? null,
    review_model_version: call?.model_version ?? null,
    review_input_tokens: call?.input_tokens ?? null,
    review_output_tokens: call?.output_tokens ?? null,
  };
}

/** One stored review of a draft card text. */
export const SpecReviewRow = z.strictObject({
  card_id: z.string(),
  round: z.number().int(),
  verdict: z.enum(["PASS", "FAIL", "NONE"]),
  reply: z.string(),
  draft_sha256: z.string(),
  draft: z.string().nullable(),
  at: z.number().int(),
  ...ReviewCallColumns,
  ...DesignColumns,
});
export type SpecReviewRow = z.infer<typeof SpecReviewRow>;

const SpecEvidenceAttempt = z.strictObject({
  id: z.number().int(),
  card: z.string(),
  project: z.string(),
  environment: z.string(),
  binding: z.string(),
  draft_sha256: z.string(),
  review_round: z.number().int().nullable(),
});
export type SpecEvidenceAttempt = z.infer<typeof SpecEvidenceAttempt>;

const REPO_NEED_COLUMNS = "repo, name, install, check_cmd, status, updated_at";

/** A repo-level recipe and the status of its last run. */
export const NeedRow = z.strictObject({
  repo: z.string().min(1),
  name: z.string().min(1),
  install: z.string().min(1),
  check_cmd: z.string().min(1),
  status: z.enum(["missing", "installing", "ready"]),
  updated_at: z.number().int().nonnegative(),
});
export type NeedRow = z.infer<typeof NeedRow>;

/** A machine-level need: what a VM must have, how to check it, and how to install it. */
export const MachineNeedRow = z.strictObject({
  name: z.string().min(1),
  install: z.string().min(1),
  check_cmd: z.string().min(1),
  /** `all`, or the machine aliases it applies to, comma separated. */
  machines: z.string().min(1),
  /** Stored as 0 or 1. */
  sudo: z
    .number()
    .int()
    .min(0)
    .max(1)
    .transform((v) => v === 1),
  updated_at: z.number().int().nonnegative(),
});
export type MachineNeedRow = z.infer<typeof MachineNeedRow>;

/** The result of one machine's last check of one machine need. */
export const MachineCheckRow = z.strictObject({
  machine: z.string().min(1),
  name: z.string().min(1),
  /** Stored as 0 or 1. */
  has: z
    .number()
    .int()
    .min(0)
    .max(1)
    .transform((v) => v === 1),
  checked_at: z.number().int().nonnegative(),
});
export type MachineCheckRow = z.infer<typeof MachineCheckRow>;

/** True when a need applies to the machine: `all`, or the alias is in its list. */
export function needAppliesTo(need: Pick<MachineNeedRow, "machines">, machine: string): boolean {
  return need.machines === "all" || need.machines.split(",").includes(machine);
}

/** True when a process with this id runs on this host; a process of another user counts. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}

/** A request to reset the verify cap of a card by code. */
export type VerifyResetRequest = {
  readonly key: string;
  readonly card: string;
  /** The id of the `card.blocked` event the request is for. */
  readonly end: number;
  readonly cause: string | null;
};

/** True when a blocked reason names the verify cap and nothing else. */
function isVerifyCapReason(reason: string, card: string): boolean {
  const esc = card.replace(/[^\w-]/g, "");
  return new RegExp(
    `^[\\s.]*(?:devd verify:\\s*)?(?:${esc}:\\s*)?(?:\\d+ failed and \\d+ running )?verifies already reach the cap(?: of \\d+)?(?:; rerun when they end)?[\\s.]*$`,
    "i",
  ).test(reason);
}

/** Failed verifies after which a card is blocked until a human resets it. */
export const VERIFY_FAIL_CAP = 10;

/** A running verify older than this is dead: the test gate ceiling is 300 s. */
const STALE_VERIFY_MS = 15 * 60_000;

/** The failed verifies of one card, the verifies still running, and whether the cap is reached. */
export type VerifyBudget = {
  readonly failures: number;
  readonly running: number;
  readonly blocked: boolean;
};

/** What a spawn stored about one run of an Engineer, so the run can be replayed. */
export const RunManifestRow = z.strictObject({
  run_id: z.string().min(1),
  card_id: z.string().min(1),
  card_title: z.string(),
  card_description: z.string(),
  acceptance_criteria: z.string(),
  base_sha: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  first_message: z.string(),
  devd_version: z.string(),
  created_at: z.number().int().nonnegative(),
});
export type RunManifestRow = z.infer<typeof RunManifestRow>;

/** A manifest with the sha256 key of each role text file it loaded, by file name. */
export type RunManifest = RunManifestRow & { readonly blobs: Readonly<Record<string, string>> };

/** A replayable manifest of a landed card, with the text of its blobs by name. */
export type ReplayCandidate = {
  readonly manifest: RunManifest;
  readonly card_class: string;
  readonly landed_at: number;
  readonly blobs: Readonly<Record<string, { readonly sha256: string; readonly content: string }>>;
};

/** The SHA-256 hex of the given bytes: the key of a role text blob. */
function blobKey(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** One incident: a check that fails on a commit of origin/main. */
export const BaseRedRow = z.strictObject({
  repo: z.string(),
  base_commit: z.string(),
  check_id: z.string(),
  state: z.enum(["open", "released"]),
  first_seen_at: z.number().int(),
  released_at: z.number().int().nullable(),
  released_by: z.string().nullable(),
  evidence: z.string(),
});
export type BaseRedRow = z.infer<typeof BaseRedRow>;

/** The landed state of a card: `verifying` until a post-merge verdict, then `done`. */
export const LandingStateRow = z.strictObject({
  card_id: z.string().min(1),
  state: z.enum(["verifying", "done"]),
  substate: z.enum(["landed", "post-merge-verify", "verified"]),
  seq: z.number().int().positive(),
  updated_at: z.number().int().nonnegative(),
});
export type LandingStateRow = z.infer<typeof LandingStateRow>;

/** One post-merge verification task of a landing, with its one execution record. */
export const TaskRow = z.strictObject({
  task_id: z.string().min(1),
  card_id: z.string().min(1),
  kind: z.literal("post-merge-verify"),
  state: z.enum(["open", "running", "closed", "void"]),
  commit_sha: z.string().min(1),
  created_at: z.number().int().nonnegative(),
  closed_at: z.number().int().nullable(),
  claimer: z.string().nullable(),
  session_id: z.string().nullable(),
  started_at: z.number().int().nullable(),
  finished_at: z.number().int().nullable(),
  outcome: z.string().nullable(),
});
export type TaskRow = z.infer<typeof TaskRow>;

/** The stored state a verdict gives: a PASS finishes the card, any other leaves it verifying. */
function outcomeState(outcome: "PASS" | "FAIL" | "CANNOT_JUDGE"): {
  state: LandingStateRow["state"];
  substate: LandingStateRow["substate"];
} {
  return outcome === "PASS"
    ? { state: "done", substate: "verified" }
    : { state: "verifying", substate: "post-merge-verify" };
}

/** What a step of `advanceCardState` names besides the place: the landing it is for. */
export type CardStateStep = {
  readonly commit: string;
  /** A claim: the session and the claimer that run the task. */
  readonly session?: string;
  readonly claimer?: string;
  /** A close: the verdict of the verifier. */
  readonly outcome?: "PASS" | "FAIL" | "CANNOT_JUDGE";
};

export type CardStateAdvance = { readonly applied: boolean; readonly row: LandingStateRow | null };

/**
 * The stage a tracker read moves a card to, or null: Todo for a stored `backlog` card and Backlog
 * for a stored `todo` card, when the tracker was last sent the stored stage. Both are not-started
 * stages, so the move is a person's, made outside devd.
 */
function personsMove(
  stored: CardStage,
  written: WrittenStage | null,
  observed: ObservedStage,
): "todo" | "backlog" | null {
  if (written !== stored) return null;
  if (stored === "backlog" && observed === "todo") return "todo";
  if (stored === "todo" && observed === "backlog") return "backlog";
  return null;
}

export const LATEST_SCHEMA_VERSION = MIGRATIONS.length;

/** The query of `hasTickActAfter`; a test reads its plan. */
/**
 * The query of `claimDeploy`: a row when a launch of a project of `$group` blocks the claim. The
 * results are read one time into `res`; each launch looks up its result by a join (a launch with
 * no match has `res.p` NULL), not by a scan of all results for each launch.
 */
export const DEPLOY_CLAIM_BLOCKED_SQL = `WITH res AS MATERIALIZED (
             SELECT json_extract(data, '$.project') AS p, json_extract(data, '$.commit') AS c,
                    json_extract(data, '$.attempt') AS a
             FROM events WHERE kind = 'deploy.result')
           SELECT 1 FROM (
             SELECT json_extract(data, '$.project') AS p, json_extract(data, '$.commit') AS c,
                    json_extract(data, '$.attempt') AS a
             FROM events WHERE kind = 'deploy.launch') l
           LEFT JOIN res ON res.p = l.p AND res.c = l.c AND res.a = l.a
           WHERE l.p IN (SELECT value FROM json_each($group))
           AND ((l.c = $commit AND l.a >= $attempt) OR res.p IS NULL)
           LIMIT 1`;

export const TICK_ACT_AFTER_SQL = `SELECT 1 AS found FROM events
  WHERE kind = 'tick.act' AND json_extract(data, '$.key') = $key
    AND json_extract(data, '$.action') = $action AND id > $after
  LIMIT 1`;

/** The query of `latestTlWakeAct`: the newest act of one key. The key index finds the rows of the key. */
export const LATEST_TL_WAKE_ACT_SQL = `SELECT id, at, kind, data FROM events INDEXED BY events_tick_act_key
  WHERE kind = 'tick.act' AND json_extract(data, '$.key') = $key
  ORDER BY id DESC LIMIT 1`;

/** The query of `tlWakeFailedAfter`: whether a failed tell of the key has an id above `after`. */
/** The newest park or unpark event of one card, through the card index. */
export const LATEST_PARK_EVENT_SQL = `SELECT id, kind, at, data FROM events
  WHERE kind IN ('card.parked', 'card.unparked') AND json_extract(data, '$.card') = $card
    AND json_extract(data, '$.project') = $project
  ORDER BY id DESC LIMIT 1`;

/** The owner-need events of one card, through the kind and card index (`events_kind_card_connection`). */
export const OWNER_NEED_EVENTS_OF_CARD_SQL = `SELECT id, at, kind, data FROM events INDEXED BY events_kind_card_connection
  WHERE kind IN ('owner_need.added', 'owner_need.met', 'owner_need.closed') AND json_valid(data)
    AND json_extract(data, '$.card') = $card
  ORDER BY id`;

/**
 * The events of one card and some kinds, through `events_kind_card_connection`. The query names
 * the index, so a change of the table statistics cannot send it to `events_by_card`, which reads
 * every event of the card. `$kinds` is a JSON array of kinds.
 */
export const CARD_EVENTS_OF_KIND_SQL = `SELECT id, at, kind, data FROM events INDEXED BY events_kind_card_connection
  WHERE kind IN (SELECT value FROM json_each($kinds)) AND json_valid(data)
    AND json_extract(data, '$.card') = $card
  ORDER BY id`;

/** The events of one kind whose key is this string, through `events_kind_key`. The type test keeps
 * an object or array key, which reads back as JSON text, from matching its serialized form. */
export const EVENTS_WITH_KEY_SQL = `SELECT id, at, kind, data FROM events
  WHERE kind = $kind AND ev_key = $key
  ORDER BY id`;

/** The only values of `messages.close_reason`: the reader, the writers and a database check use this list. */
export const CLOSE_REASONS = z.enum([
  "answered",
  "settled",
  "sender-gone",
  "expired",
  "card-finished",
]).options;

/** Why an ask closed. */
export type CloseReason = (typeof CLOSE_REASONS)[number];

const isCloseReason = (v: string): v is CloseReason => CLOSE_REASONS.some((r) => r === v);

/** The query of `runningSessions`. `status <> 'gone'` stands alone, so the query uses the partial
 * index `sessions_live_name` and does not scan the gone rows. A `NOT IN` list cannot use it. */
export const RUNNING_SESSIONS_SQL = `SELECT * FROM sessions
  WHERE status <> 'gone' AND status <> 'unreachable' ORDER BY started_at, rowid`;

/** Whether a session of the name has one of the statuses. `status <> 'gone'` lets the lookup use
 * `sessions_live_name`, so it does not read the gone rows of the name. */
export const SESSION_NAMED_IN_SQL = `SELECT 1 AS found FROM sessions
  WHERE name = $name AND status <> 'gone' AND status IN (SELECT value FROM json_each($statuses))
  LIMIT 1`;

export const TL_WAKE_FAILED_AFTER_SQL = `SELECT 1 AS found FROM events
  WHERE kind = 'tlwake.failed' AND json_extract(data, '$.key') = $key AND id > $after
  LIMIT 1`;

/**
 * The query of `latestExitOf`: the id of the newest exit of one session. The exit index seeks the
 * end of the session's entries, so a long exit history costs no more; a test reads its plan.
 */
export const LATEST_EXIT_OF_SQL = `SELECT id FROM events INDEXED BY events_session_exit
  WHERE kind = 'session.exit' AND json_extract(data, '$.session') = $session
  ORDER BY id DESC
  LIMIT 1`;

/**
 * The query of `latestExitTimes`: for each session of a list (`$ids`, a JSON array), the latest
 * time of all its exits, one row per session and at most `$limit` rows. Each session costs one
 * seek of the time index, so a long exit history of one session costs no more; a test reads its
 * plan.
 */
export const LATEST_EXIT_TIMES_SQL = `SELECT j.value AS session,
  (SELECT max(at) FROM events INDEXED BY events_session_exit_at
    WHERE kind = 'session.exit' AND json_extract(data, '$.session') = j.value) AS at
  FROM json_each($ids) AS j
  LIMIT $limit`;

/** A string, number or boolean as it is; anything else, and a missing value, as null. */
function jsonScalar(v: unknown): string | number | boolean | null {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null;
}

/** The most characters of a push to the owner. */
export const MAX_PUSH_TEXT = 400;

/** The most characters of a push of kind `digest`: the owner digest is up to 8 lines. */
export const MAX_DIGEST_PUSH_TEXT = 4000;

/** The kinds a sender may name that are never pushed. */
const SILENT_KINDS: readonly unknown[] = ["spec-pass", "card-filed", "hand-fix", "tick-error"];

/** How long an open request to the owner counts as live. */
export const OWNER_RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const OWNER_REQUEST_SQL = "(type = 'ask' OR (type = 'message' AND substr(text, 1, 7) = 'BLOCKED'))";
const TAGGED = /^(?:BLOCKED|RELEASE|SUMMARY)(?:$|[: ])/;
/** The push classes any sender may use; `URGENT` is for an EM session only. */
const PUSH_CLASSES: readonly unknown[] = ["BLOCKED", "RELEASE", "SUMMARY"];
const MESSAGE_NUMBER = /(?<!\w)(?:message|msg)\s+\d+(?!\w)|(?<!\w)#\d+(?!\w)/i;
const EDGE_PUNCT = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/** Whether a line holds an id token of a configured key with fewer than 3 other tokens. */
function bareIdLine(line: string, keys: ReadonlySet<string>): boolean {
  const tokens = line
    .split(/\s+/)
    .filter((t) => t !== "")
    .map((t) => t.replace(EDGE_PUNCT, ""));
  const ids = tokens.filter((t) => {
    const dash = t.lastIndexOf("-");
    return dash > 0 && keys.has(t.slice(0, dash)) && /^\d+$/.test(t.slice(dash + 1));
  }).length;
  return ids > 0 && tokens.length - ids < 3;
}

export type PushRefusal =
  | "role"
  | "kind"
  | "untagged"
  | "too-long"
  | "bare-id"
  | "message-number"
  | "pane-frame"
  | "escalation"
  | "spec-cap-notice";

/** Ask classes that go to the EM inbox instead of the owner. */
const ROUTINE_ASK_CLASSES: readonly string[] = [
  "review-cap-raise",
  "spec-cap-raise",
  "verify-reset",
  "milestone-move",
];
/** The only ask classes that may reach the owner. */
const OWNER_ASK_CLASSES: readonly string[] = [
  "goal",
  "money",
  "credential",
  "new-vm",
  "owner-decision",
];

/** Every ask class `devd ask owner` accepts: the one list the check and the refusal text share. */
export const ASK_CLASSES: readonly string[] = [...ROUTINE_ASK_CLASSES, ...OWNER_ASK_CLASSES];

/** Whether a value is one of the given ask classes. */
const isAskClass = (list: readonly string[], v: unknown): boolean => list.some((c) => c === v);

/** The senders that are devd itself or the owner: they have no session, and the role rule skips them. */
/** The address of the operator session (`devd spawn operator`). */
export const OPS_ADDRESS = "ops";

const INTERNAL_SENDERS: ReadonlySet<string> = new Set(["poll", "tick", "owner", "devd"]);

/**
 * Whether the push carries a valid tag. A stored class decides when there is one: the class is
 * never read from the text. A push with no class keeps the older rule, a tag on line 1.
 */
function pushTagged(m: {
  text: string;
  emSession?: boolean;
  class?: unknown;
  ask?: boolean;
}): boolean {
  // An ask's class names the kind of ask, not a push class.
  if (m.class === undefined || m.ask === true) return TAGGED.test(m.text.split("\n")[0] ?? "");
  if (m.class === "URGENT") return m.emSession === true;
  return PUSH_CLASSES.includes(m.class);
}

/** The first push rule a push breaks, or null when it may be sent. `isEm` is the role rule's result. */
function pushRefusal(
  m: {
    text: string;
    isEm: boolean;
    /** True only for an EM session, not for devd's own senders. */
    emSession?: boolean;
    push_kind?: unknown;
    class?: unknown;
    ask?: boolean;
  },
  maxText = MAX_PUSH_TEXT,
  idKeys: ReadonlySet<string> = new Set(),
): PushRefusal | null {
  if (!m.isEm) return "role";
  if (SILENT_KINDS.includes(m.push_kind)) return "kind";
  if (!pushTagged(m)) return "untagged";
  if (m.text.length > (m.push_kind === "digest" ? MAX_DIGEST_PUSH_TEXT : maxText))
    return "too-long";
  if (m.text.split("\n").some((l) => bareIdLine(l, idKeys))) return "bare-id";
  if (MESSAGE_NUMBER.test(m.text)) return "message-number";
  // A quoted prompt line only counts after a box-drawing run, so the run test covers both.
  if (/[\u2500-\u257f]{4}/.test(m.text)) return "pane-frame";
  if (/escalated from ask/i.test(m.text)) return "escalation";
  if (/Spec review .* reached its \d+ review rounds/i.test(m.text)) return "spec-cap-notice";
  return null;
}

const PUSH_REASONS = z.enum([
  "role",
  "kind",
  "untagged",
  "too-long",
  "bare-id",
  "message-number",
  "pane-frame",
  "escalation",
  "spec-cap-notice",
  "not-owner-clear",
]);

/** One push to the owner that the push rules refused. */
export const RefusedPush = z.strictObject({
  id: z.number().int().positive(),
  at: z.number().int().nonnegative(),
  sender: z.string(),
  kind: z.string().nullable(),
  reason: PUSH_REASONS,
  text: z.string(),
});
export type RefusedPush = z.infer<typeof RefusedPush>;

/** Card class = number of changed files in the merged diff. */
export const CardClass = z.enum(["1-3", "4-10", "11+"]);
export type CardClass = z.infer<typeof CardClass>;

const tokenCount = z.number().int().nonnegative().nullable();
const epochMs = z.number().int().nonnegative().nullable();

export const CardRow = z.strictObject({
  card_id: CardId,
  repo: z.string().min(1),
  card_class: CardClass.nullable(),
  spawn_time: epochMs,
  merge_time: epochMs,
  wall_time_ms: z.number().int().nonnegative().nullable(),
  input_tokens: tokenCount,
  cache_read_tokens: tokenCount,
  cache_creation_tokens: tokenCount,
  output_tokens: tokenCount,
});
export type CardRow = z.infer<typeof CardRow>;

/** A message id row of `Store.pointers`, built once like `POINTER_ROW`. */
const MESSAGE_ID_ROW = z.strictObject({ id: z.number() });
/** One row of `Store.pointers`, built once: zod compiles a schema on its first parse. */
export const POINTER_ROW = z.strictObject({ at: z.number(), message: z.number() });
const AUTOMATIC_POINTER_ROW = z.strictObject({
  message: z.number(),
  text: z
    .string()
    .min(1)
    .max(399)
    .regex(/^[^\r\n]+$/),
});

const FollowupStatus = z.enum(["open", "filing", "filed", "dropped"]);

/** A claim older than this many milliseconds is stale; exactly this old is still fresh. */
export const STALE_FILING_MS = 600_000;

/** A deferred step recorded on a card, owned by one connection. */
export const FollowupRow = z.strictObject({
  id: z.number().int().positive(),
  card_id: z.string().min(1),
  connection: z.string().min(1),
  text: z.string().min(1),
  status: FollowupStatus,
  filed_card: z.string().nullable(),
  drop_reason: z.string().nullable(),
  added_at: z.number().int().nonnegative(),
  closed_at: z.number().int().nonnegative().nullable(),
  claim_token: z.string().min(1).nullable(),
  filing_started_at: z.number().int().nonnegative().nullable(),
});
export type FollowupRow = z.infer<typeof FollowupRow>;

/** The columns a FollowupRow holds: `request_id` stays in the table. */
const FOLLOWUP_COLUMNS =
  "id, card_id, connection, text, status, filed_card, drop_reason, added_at, closed_at, claim_token, filing_started_at";
const FOLLOWUP_F_COLUMNS = FOLLOWUP_COLUMNS.split(", ")
  .map((c) => `f.${c}`)
  .join(", ");

/**
 * True for follow-up `f` while no tech lead was told of it. A tell row whose message went to
 * another address (the EM's notice of a failed check) does not count: the TL owns follow-ups.
 */
const NOT_TOLD_TL = `NOT EXISTS (
  SELECT 1 FROM followup_tells t JOIN messages m ON m.id = t.message_id
  WHERE t.followup_id = f.id AND m.to_addr LIKE 'tl:%'
)`;

/**
 * The query of `followupsToTell`. The event lookup names `events_kind_card_connection` (with
 * `json_valid(e.data)`, the condition of that partial index), so it reads the events of the card
 * and not every event of the two kinds. The unary plus drops the text affinity of `f.card_id`:
 * with it SQLite compares the index expression as text and walks every event of the kind.
 */
export const FOLLOWUPS_TO_TELL_SQL = `SELECT ${FOLLOWUP_F_COLUMNS} FROM followups f
  WHERE f.connection = $connection AND f.status = 'open'
    AND ${NOT_TOLD_TL}
    AND (
      EXISTS (
        SELECT 1 FROM events e INDEXED BY events_kind_card_connection
        WHERE e.kind IN ('card.done', 'card.blocked') AND json_valid(e.data)
          AND json_extract(e.data, '$.card') = +f.card_id
      )
      OR EXISTS (SELECT 1 FROM pmv_verdicts v WHERE v.card_id = f.card_id)
    )
  ORDER BY f.id`;

export type FollowupDropResult =
  | { readonly kind: "dropped" }
  | { readonly kind: "not-found" }
  | { readonly kind: "being-filed"; readonly message: string }
  | { readonly kind: "not-open"; readonly status: "filed" | "dropped" };

type FollowupClaimRefusal =
  | { readonly kind: "not-found" }
  | { readonly kind: "filed"; readonly filed_card: string | null }
  | { readonly kind: "dropped" }
  | { readonly kind: "filing-fresh"; readonly age_seconds: number }
  | { readonly kind: "filing-stale"; readonly age_seconds: number };

export type FollowupClaimResult =
  | { readonly ok: true; readonly token: string; readonly row: FollowupRow }
  | { readonly ok: false; readonly refusal: FollowupClaimRefusal };

/**
 * A tracker card as last read from the tracker, keyed by connection and Linear id: the
 * same id can exist in two workspaces. The tracker wins, so a read replaces the row.
 */
export const TrackerCardRow = z.strictObject({
  connection: z.string().min(1),
  linear_id: LinearId,
  title: z.string(),
  state_id: z.string().min(1),
  state_name: z.string().min(1),
  url: z.string(),
  refreshed_at: z.number().int().nonnegative(),
  /** The scope item of the last read, as JSON; null when the row was cached before it was kept. */
  item: z.string().nullable().optional(),
});
export type TrackerCardRow = z.infer<typeof TrackerCardRow>;

/** What a stored `card_tracker.written_stage` holds: a stage, or `backlog` for a card sent back. */
export const WrittenStage = CardStage;
export type WrittenStage = z.infer<typeof WrittenStage>;

/** One row for each card: devd's own stage. `setCardStage` is the only writer. */
export const CardStageRow = z.strictObject({
  card: z.string().min(1),
  stage: CardStage,
  seq: z.number().int().min(1),
  set_at: z.number().int().nonnegative(),
});
export type CardStageRow = z.infer<typeof CardStageRow>;

/**
 * One row for each card: the stage devd last wrote to the tracker, the stage the last tracker
 * read showed, when that was, and the drift (reads that differed since the last agreement).
 */
export const CardTrackerRow = z.strictObject({
  card: z.string().min(1),
  written_stage: WrittenStage.nullable(),
  observed_stage: z.enum([...CardStage.options, "other"]).nullable(),
  observed_at: z.number().int().nonnegative().nullable(),
  drift: z.number().int().nonnegative(),
  drift_since: z.number().int().nonnegative().nullable(),
});
export type CardTrackerRow = z.infer<typeof CardTrackerRow>;

/** The card's title and description as `devd spawn` last read them, per connection. */
export const CardTextRow = z.strictObject({
  card_id: z.string().min(1),
  connection: z.string().min(1),
  title: z.string(),
  description: z.string(),
  saved_at: z.number().int().nonnegative(),
});
export type CardTextRow = z.infer<typeof CardTextRow>;

/** A full git object id: SHA-1 or SHA-256. */
const GitObjectId = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "a full git object id");

/** One row of `repo_landings`: the landing of one repo of a card of several repositories. */
export const RepoLandingRow = z.strictObject({
  card_id: z.string().min(1),
  repo_key: z.string().min(1),
  repo: z.string().min(1),
  commit_sha: GitObjectId,
  base_commit: GitObjectId,
  head_tree: GitObjectId,
  changed_files: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  merged_at: z.number().int().nonnegative().nullable(),
});
export type RepoLandingRow = z.infer<typeof RepoLandingRow>;
/** A repo landing as its writer gives it: the store sets `at`. */
export const RepoLandingInput = RepoLandingRow.omit({ at: true });
export type RepoLandingInput = z.infer<typeof RepoLandingInput>;

/** One Engineer proof of a numbered criterion, as a `proof.posted` event holds it. */
export const ProofRow = z.strictObject({
  card: z.string().min(1),
  criterion: z.number().int().positive(),
  verdict: z.enum(["PASS", "FAIL"]),
  commit: GitObjectId,
  evidence: z.string().trim().min(1),
  /** The command that was run and its output; a PASS proof holds both. Older proofs hold neither. */
  command: z.string().min(1).optional(),
  output: z.string().min(1).optional(),
  /** The environment the proof was recorded in; absent for a proof made in the worktree. */
  environment: z.string().min(1).optional(),
  session: z.string().min(1).optional(),
  at: z.number().int().nonnegative(),
});
export type ProofRow = z.infer<typeof ProofRow>;
export const ProofInput = ProofRow.omit({ at: true });
export type ProofInput = z.infer<typeof ProofInput>;

/** One run of a card's failing command on the base, as a `card.cause-run` event holds it. */
export const CauseRun = z.strictObject({
  card: z.string().min(1),
  rev: z.number().int().nonnegative(),
  base: GitObjectId,
  command: z.string().min(1),
  exit_code: z.number().int(),
  output: z.string(),
});
export type CauseRun = z.infer<typeof CauseRun>;

/** One `devd pmv` verdict: the overall result and the JSON of the per-criterion results. */
/** An unsettled landing no longer keeps its worktree this long after its newest landing or verdict. */
export const LANDING_EXPIRES_MS = 3 * 24 * 3_600_000;

export const PmvVerdictRow = z.strictObject({
  card_id: CardId,
  commit_sha: GitObjectId,
  verdict: z.enum(["PASS", "FAIL", "CANNOT_JUDGE"]),
  criteria: z.string().min(1),
  at: z.number().int().nonnegative(),
  ...ReviewCallColumns,
  ...DesignColumns,
});
export type PmvVerdictRow = z.infer<typeof PmvVerdictRow>;

/**
 * What the retro stores of a finding: its cause, the pattern shape ids it joins, the cost of those
 * shapes at filing per unit (a unit is a pattern unit or `rows`), the fix it proposes and the
 * retro session that filed it.
 */
export const Finding = z.strictObject({
  cause: z.string(),
  fix: z.string(),
  shapes: z.array(z.string()),
  cost: z.record(z.string(), z.number()),
  run: z.string(),
});
export type Finding = z.infer<typeof Finding>;

/** One blocker of a card (see `blockers`). */
export type BlockerState = "open" | "closed";
/** The second level: `open`, `overdue` and `answered` are under `open`; `closed` under `closed`. */
export type BlockerSubstate = "open" | "overdue" | "answered" | "closed";
/** What a blocker is: a card's blocker, an owner need or an ask. */
export type BlockerKind = "card" | "need" | "ask";
/** The kind of a blocker that a typed ask opens. */
export const ASK_BLOCKER: BlockerKind = "ask";
export type RemedyKind = "self" | "card-edit" | "config" | "none";
export type BlockerRow = {
  readonly id: number;
  readonly card: string;
  readonly project: string;
  /** The holder: `tl:<project>`, `em` or `owner`. */
  readonly owner: string;
  readonly state: BlockerState;
  readonly substate: BlockerSubstate;
  /** Counts the moves; `moveBlocker` raises it by one. */
  readonly seq: number;
  readonly kind: BlockerKind;
  readonly cause: string;
  readonly detail: string;
  readonly remedy_kind: RemedyKind;
  /** The exact edit or command; empty for `self` and `none`. */
  readonly remedy: string;
  /** The check that ends the blocker, as JSON text (`BlockerCheck`). */
  readonly recheck: string;
  /** The card's tracker stage when the blocker opened. */
  readonly stage: string | null;
  readonly opened_at: number;
  readonly deadline_at: number | null;
  readonly tl_deliveries: number;
  readonly em_deliveries: number;
  readonly closed_at: number | null;
  readonly closing_fact: string | null;
  readonly closing_kind: string | null;
  /** 1 for a blocker of a card that a verifier filed: it wakes no TL. */
  readonly fixture: number;
  readonly comment_id: string | null;
  readonly answer: string | null;
};
/** What opens a blocker. */
export type NewBlocker = Pick<
  BlockerRow,
  "card" | "project" | "cause" | "detail" | "remedy_kind" | "remedy" | "recheck"
> & {
  readonly stage?: string | null;
  readonly fixture?: boolean;
  readonly kind?: BlockerKind;
  /** The first holder; `tl:<project>` when not given (see `blockerRoute`). */
  readonly holder?: string;
};

/** The closing kinds a close writes. `card-ended` is written by a card end. */
export type BlockerClosingKind = "self" | "tl-fix" | "em-answer" | "card-ended";

/** Throws when the move is outside the table, or a close names no fact and kind. */
function checkBlockerMove(
  row: BlockerRow,
  substate: BlockerSubstate,
  holder: string,
  hasClosing: boolean,
): void {
  if (!blockerMoveAllowed(row, substate, holder))
    throw new Error(
      `blocker ${row.id} may not move from ${row.state}/${row.substate} (${row.owner}) to ${substate} (${holder})`,
    );
  if (substate === "closed" && !hasClosing)
    throw new Error(`blocker ${row.id}: a close names its fact and kind`);
}

/** The deadline after a move: none when it closes, the old one for the same holder, else the new holder's. */
function blockerDeadline(
  row: BlockerRow,
  substate: BlockerSubstate,
  holder: string,
  now: number,
): number | null {
  if (substate === "closed") return null;
  return holder === row.owner ? row.deadline_at : now + blockerDeadlineMs(holder);
}

/** True when two stored card names are one card: equal, or the same tracker id. */
const sameCard = (a: string, b: string): boolean => a === b || trackerIdOf(a) === trackerIdOf(b);

/** True when `text` is a recheck of the shared `BlockerCheck` schema: one that the tick can run. */
function blockerCheckReadable(text: string): boolean {
  try {
    return BlockerCheck.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

/** The most TL deliveries and EM deliveries of one blocker. */
export const BLOCKER_MAX_TL = 2;
export const BLOCKER_MAX_EM = 1;
/** The deadline of a blocker, in ms. */
export const BLOCKER_DEADLINE_MS = 30 * 60_000;
/** The deadline of a blocker that the EM or the owner holds, in ms. */
export const BLOCKER_EM_DEADLINE_MS = 24 * 60 * 60_000;

/** The deadline length that a holder gets: the TL's, or the EM's and the owner's. */
export const blockerDeadlineMs = (holder: string): number =>
  holder.startsWith("tl:") ? BLOCKER_DEADLINE_MS : BLOCKER_EM_DEADLINE_MS;

/**
 * The table of moves of a blocker. `from` is the stored row; `to` the substate and holder asked.
 * open to overdue (the deadline passed, same holder); overdue or open with a TL to open with
 * the EM (the next holder, once, since an EM holder has no next); open with the EM or the owner
 * to answered; answered back to open with the TL; any open one to closed.
 */
function blockerMoveAllowed(
  from: Pick<BlockerRow, "state" | "substate" | "owner">,
  to: BlockerSubstate,
  holder: string,
): boolean {
  if (from.state === "closed") return false;
  if (to === "closed") return true;
  const tl = from.owner.startsWith("tl:");
  if (to === "overdue") return from.substate === "open" && holder === from.owner;
  if (to === "answered") return from.substate !== "answered" && !tl && holder === from.owner;
  // to is open
  if (from.substate === "answered") return !tl && holder.startsWith("tl:");
  if (from.substate === "overdue" || from.substate === "open")
    return (tl || from.owner === "owner") && holder === "em";
  return false;
}

/** One gap: a cause (project, kind, resource) that blocks several cards. */
export type GapState =
  | "open"
  | "reported"
  | "approved"
  | "declined"
  | "fix-landed"
  | "fixed"
  | "reopened";
export type GapRow = {
  readonly id: number;
  readonly project: string;
  readonly cause_kind: string;
  readonly resource: string;
  readonly state: GapState;
  /** The cards counted at the last step. */
  readonly cards: string[];
  readonly count_at_report: number;
  /** When a report became due and was not sent; null when none waits. */
  readonly waiting_at: number | null;
  /** When the fix card was seen done. */
  readonly landed_at: number | null;
  /** The finding of a row of kind `pattern`; null for every other kind. */
  readonly finding: Finding | null;
};
type GapRaw = Omit<GapRow, "cards" | "finding"> & { cards: string; finding: string | null };
export type GapChangeRow = {
  readonly id: number;
  readonly gap_id: number;
  readonly change: "report" | "answer" | "fix-card" | "check";
  readonly at: number;
  readonly by: string;
  readonly detail: Record<string, z.core.util.JSONType>;
};
type GapChangeRaw = Omit<GapChangeRow, "detail"> & { detail: string };

/** The entries of `o` that have a value. */
function definedOnly(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

export const PmvVerdictInput = PmvVerdictRow.omit({
  at: true,
  design_sha256: true,
  design_updated_at: true,
  review_tool: true,
  review_model: true,
  review_model_version: true,
  review_input_tokens: true,
  review_output_tokens: true,
}).extend({
  /** The call of the reviewer that gave the verdict. */
  call: ReviewCall.nullish(),
  /** The repair work of a failed verdict, as `devd pmv` printed it; the tick sends it to an Engineer. */
  repair: z.string().min(1).optional(),
  /** The numbers of the criteria still open in this verdict, after waivers. */
  open: z.array(z.number().int().positive()).optional(),
  waits: z
    .array(
      z.strictObject({
        criterion: z.number().int().positive(),
        kind: z.enum(["release", "environment"]),
        version: z.string().min(1),
      }),
    )
    .optional(),
  facts: z
    .strictObject({
      environment: z.enum(["absent", "installed", "web"]),
      holds: z.string().optional(),
      command_failure: z.boolean(),
      open_deployed_criteria: z.array(z.number().int().positive()),
    })
    .optional(),
});
export type PmvVerdictInput = z.infer<typeof PmvVerdictInput>;

export const PmvHoldRow = z.strictObject({
  card_id: CardId,
  commit_sha: GitObjectId,
  dependency: z.string().min(1),
  held_at: z.number().int().nonnegative(),
  claimed_by: z.string().min(1).nullable(),
  claimed_at: z.number().int().nonnegative().nullable(),
});
export type PmvHoldRow = z.infer<typeof PmvHoldRow>;

export const MergedLanding = z.strictObject({
  card_id: CardId,
  repo: z.string(),
  commit_sha: GitObjectId,
  verdict: z.enum(["PASS", "FAIL", "CANNOT_JUDGE"]).nullable(),
  criteria: z.string().nullable(),
});
export type MergedLanding = z.infer<typeof MergedLanding>;
const JsonObject = z.record(z.string(), z.json());

/**
 * The outcome of one `devd verify` run, keyed by card, the base commit (the merge base
 * with the default branch) and HEAD's tree id. A new commit with the same tree and base
 * (a squash) keeps the key; a rebase or any code change makes a new one.
 */
export const VerificationRow = z.strictObject({
  card_id: CardId,
  base_commit: GitObjectId,
  tree_id: GitObjectId,
  passed: z.boolean(),
  verified_at: z.number().int().nonnegative(),
  /** The whole result as JSON. src/verify owns its shape. */
  result: JsonObject,
});
export type VerificationRow = z.infer<typeof VerificationRow>;

/** Which part of `devd verify` a row records: before the code review, or after it. */
export type VerifyStage = "static" | "full";

/** A verifications row as SQLite returns it: `passed` is 0 or 1 and `result` is JSON text. */
const StoredVerification = VerificationRow.extend({
  passed: z.union([z.literal(0), z.literal(1)]).transform((v) => v === 1),
  result: z.string().transform((text, ctx) => {
    const parsed = JsonObject.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
    ctx.addIssue({ code: "custom", message: "result is not a JSON object" });
    return z.NEVER;
  }),
});

/**
 * One review verdict, keyed by card, base commit and the tree id of HEAD. Rows are
 * only added: the latest row for a key is the verdict that counts.
 */
export const ReviewVerdictRow = z.strictObject({
  id: z.number().int().positive(),
  card_id: z.string().min(1),
  base_commit: z.string().min(1),
  head_tree: z.string().min(1),
  round: z.number().int().positive(),
  verdict: z.enum(["PASS", "FAIL"]),
  /** The findings as JSON text; the review gate owns their shape. */
  findings: z.string(),
  at: z.number().int().nonnegative(),
  /** True when the verdict used the rebase-review budget, not a normal round. */
  rebase_review: z.boolean(),
  /** The tree of the old key when a rebase carried this PASS over; null otherwise. */
  carried_from_tree: z.string().min(1).nullable(),
  /** The id of the row a carried PASS was carried from; null for a row stored before it was kept. */
  carried_from_id: z.number().int().positive().nullish(),
  ...ReviewCallColumns,
});
export type ReviewVerdictRow = z.infer<typeof ReviewVerdictRow>;
export type NewReviewVerdict = Omit<
  ReviewVerdictRow,
  | "id"
  | "at"
  | "rebase_review"
  | "carried_from_tree"
  | "carried_from_id"
  | "review_tool"
  | "review_model"
  | "review_model_version"
  | "review_input_tokens"
  | "review_output_tokens"
> & {
  readonly rebase_review?: boolean;
  /** The call of the reviewer that gave the verdict. */
  readonly call?: ReviewCall | null | undefined;
  /** The number of the card's waivers the review settled with; unset, it is not checked. */
  readonly waivers_seen?: number | undefined;
};

/** The fields a caller gives to add a verdict; `devd hq-store` checks its input with this. */
export const NewReviewVerdict = ReviewVerdictRow.omit({
  id: true,
  at: true,
  carried_from_tree: true,
  carried_from_id: true,
  review_tool: true,
  review_model: true,
  review_model_version: true,
  review_input_tokens: true,
  review_output_tokens: true,
}).extend({
  call: ReviewCall.nullish(),
  rebase_review: z.boolean().default(false),
  waivers_seen: z.number().int().nonnegative().optional(),
});

/** Why `recordReviewVerdict` refused a row: the card's waivers are not the ones it settled with. */
export class WaiversChangedError extends Error {
  constructor() {
    super("waivers changed");
    this.name = "WaiversChangedError";
  }
}

/** A review_verdicts row as SQLite returns it: `rebase_review` is 0 or 1. */
const StoredReviewVerdict = ReviewVerdictRow.extend({
  rebase_review: z.union([z.literal(0), z.literal(1)]).transform((v) => v === 1),
});

/**
 * A card's review budget: fix rounds used, attempts without a verdict, the one raise,
 * and, once `devd ship` has rebased the card, the rebase-review rounds used.
 */
export const ReviewBudget = z.strictObject({
  rounds_used: z.number().int().nonnegative(),
  no_verdict_attempts: z.number().int().nonnegative(),
  cap_raised_at: z.number().int().nonnegative().nullable(),
  cap_extra: z.number().int().nonnegative(),
  rebase_cap_extra: z.number().int().nonnegative(),
  rebase_rounds_used: z.number().int().nonnegative(),
  rebased_at: z.number().int().nonnegative().nullable(),
});
export type ReviewBudget = z.infer<typeof ReviewBudget>;

const rowInt = z.number().int();
const rowFlag = z.union([z.literal(0), z.literal(1)]);

/**
 * The store rows one review round saw, copied verbatim with every column: the card's earlier
 * review rows, its earlier finding replies, its budget row and the verification rows of the
 * reviewed key. `restoreReviewHistory` writes them into another store.
 */
export const ReviewHistory = z.strictObject({
  review_verdicts: z.array(
    z.strictObject({
      id: rowInt.positive(),
      card_id: z.string().min(1),
      base_commit: z.string().min(1),
      head_tree: z.string().min(1),
      round: rowInt.positive(),
      verdict: z.enum(["PASS", "FAIL"]),
      findings: z.string(),
      at: rowInt,
      rebase_review: rowFlag,
      carried_from_tree: z.string().min(1).nullable(),
      carried_from_id: rowInt.positive().nullable().default(null),
      review_tool: z.string().nullable().default(null),
      review_model: z.string().nullable().default(null),
      review_model_version: z.string().nullable().default(null),
      review_input_tokens: rowInt.nullable().default(null),
      review_output_tokens: rowInt.nullable().default(null),
    }),
  ),
  finding_replies: z.array(
    z.strictObject({
      id: rowInt.positive(),
      card_id: z.string().min(1),
      finding_id: z.string().min(1),
      kind: z.enum(["fixed", "decided-by", "disputed"]),
      ref: z.string().nullable(),
      reason: z.string().nullable(),
      after_row: rowInt,
      at: rowInt,
    }),
  ),
  review_budget: z
    .strictObject({
      card_id: z.string().min(1),
      no_verdict_attempts: rowInt,
      cap_raised_at: rowInt.nullable(),
      rebased_at: rowInt.nullable(),
      cap_extra: rowInt,
      rebase_cap_extra: rowInt,
      last_cap_applied: rowInt,
      review_from: rowInt.default(0),
    })
    .nullable(),
  verifications: z.array(
    z.strictObject({
      card_id: z.string().min(1),
      base_commit: z.string().min(1),
      tree_id: z.string().min(1),
      stage: z.enum(["static", "full"]),
      legacy: rowFlag,
      passed: rowFlag,
      verified_at: rowInt,
      result: z.string(),
      repo_key: z.string(),
    }),
  ),
});
export type ReviewHistory = z.infer<typeof ReviewHistory>;

/** The tables `restoreReviewHistory` writes, each with its card column. */
const HISTORY_TABLES: readonly string[] = [
  "review_verdicts",
  "finding_replies",
  "review_budgets",
  "verifications",
];

/** One waiver of a review finding. */
export const FindingWaiverRow = z.strictObject({
  id: z.number().int().positive(),
  card_id: z.string().min(1),
  finding_id: z.string().min(1),
  reason: z.string().min(1),
  by: z.string().min(1),
  session_id: z.string().nullable(),
  at: z.number().int().nonnegative(),
  evidence: z.string().nullable().optional(),
  check_cmd: z.string().nullable().optional(),
  check_output: z.string().nullable().optional(),
  recheck: z.enum(["pending", "kept", "removed"]).nullable().optional(),
});
export type FindingWaiverRow = z.infer<typeof FindingWaiverRow>;

/** A waiver counts toward a PASS unless a TL's has not been kept by the re-check. */
function countsTowardPass(w: FindingWaiverRow): boolean {
  return w.recheck === undefined || w.recheck === null || w.recheck === "kept";
}

/** The fields of a stored finding that a waiver reads; the rest is kept as it is. */
const WaivableFinding = z.looseObject({
  id: z.string().min(1).optional(),
  file: z.string().optional(),
  severity: z.string(),
  disposition: z.string().optional(),
  arbiter: z.looseObject({ holds: z.boolean() }).optional(),
});

/** A row's findings with the id (`FL<row>x<n>` for an old one) and disposition filled in. */
function waivableOf(row: ReviewVerdictRow) {
  return z
    .array(WaivableFinding)
    .parse(JSON.parse(row.findings))
    .map((f, i) => ({
      ...f,
      id: f.id ?? `FL${row.id}x${i + 1}`,
      disposition: f.disposition ?? "blocking",
    }));
}

/**
 * The ids a waiver may name: those whose latest instance that was not held as widened is
 * `blocking`. A card's carried rows are not its own reviews and are left out.
 */
function blockingIds(rows: readonly ReviewVerdictRow[]): string[] {
  const latest = new Map<string, string>();
  for (const row of rows.filter((r) => r.carried_from_tree === null)) {
    for (const f of waivableOf(row)) {
      if (f.disposition === "widened" && latest.has(f.id)) continue;
      latest.set(f.id, f.disposition);
    }
  }
  return [...latest].filter(([, d]) => d === "blocking").map(([id]) => id);
}

/**
 * What a reply may name: the findings listed in the card's latest review row whose latest
 * instance that was not held as widened is `blocking`, with that instance's file, and `latest`,
 * the id of that row (0 when the card has none). `held` names those whose latest such instance
 * the arbiter held. Carried rows are not reviews and are left out.
 */
export function replyTargets(rows: readonly ReviewVerdictRow[]): {
  readonly latest: number;
  readonly files: ReadonlyMap<string, string>;
  readonly held: ReadonlySet<string>;
} {
  const own = rows.filter((r) => r.carried_from_tree === null).sort((a, b) => a.id - b.id);
  const last = own.at(-1);
  if (last === undefined) return { latest: 0, files: new Map(), held: new Set() };
  const state = new Map<string, { disposition: string; file: string; held: boolean }>();
  for (const row of own) {
    for (const f of waivableOf(row)) {
      if (f.disposition === "widened" && state.has(f.id)) continue;
      const held = f.arbiter?.holds === true;
      state.set(f.id, { disposition: f.disposition, file: f.file ?? "", held });
    }
  }
  const listed = new Set(waivableOf(last).map((f) => f.id));
  const files = new Map<string, string>();
  const held = new Set<string>();
  for (const [id, s] of state) {
    if (!listed.has(id) || s.disposition !== "blocking") continue;
    files.set(id, s.file);
    if (s.held) held.add(id);
  }
  return { latest: last.id, files, held };
}

/** Why `finding` is not one a reply may name, or null when it is. */
export function noReplyTarget(
  card: string,
  finding: string,
  files: ReadonlyMap<string, string>,
): string | null {
  if (files.has(finding)) return null;
  const ids = [...files.keys()];
  return `${card} has no blocking finding ${finding} in its latest review; ${
    ids.length === 0 ? "it has none" : `qualifying: ${ids.join(", ")}`
  }`;
}

export const FindingReplyKind = z.enum(["fixed", "decided-by", "disputed"]);
export type FindingReplyKind = z.infer<typeof FindingReplyKind>;

/** One reply of an Engineer to a review finding. */
export const FindingReplyRow = z.strictObject({
  id: z.number().int().positive(),
  card_id: z.string().min(1),
  finding_id: z.string().min(1),
  kind: FindingReplyKind,
  /** The commit for `fixed`, the `D` id for `decided-by`, else null. */
  ref: z.string().min(1).nullable(),
  /** The reason for `disputed`, else null. */
  reason: z.string().min(1).nullable(),
  /** The id of the card's latest non-carried review row when the reply was made, else 0. */
  after_row: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
});
export type FindingReplyRow = z.infer<typeof FindingReplyRow>;

/** The longest reason a `disputed` reply takes. */
export const REPLY_REASON_MAX = 500;

/** The input of `Store.recordFindingReply`; `expected_row` is the row id the caller read. */
export const RecordFindingReplyInput = z
  .strictObject({
    card: z.string().min(1),
    finding: z.string().min(1),
    kind: FindingReplyKind,
    ref: z.string().min(1).nullable(),
    reason: z.string().min(1).max(REPLY_REASON_MAX).nullable(),
    expected_row: z.number().int().nonnegative(),
  })
  .refine(
    (i) =>
      i.kind === "disputed"
        ? i.ref === null && i.reason !== null
        : i.ref !== null && i.reason === null,
    { message: "a reply has a ref (fixed, decided-by) or a reason (disputed), not both" },
  );
export type RecordFindingReplyInput = z.infer<typeof RecordFindingReplyInput>;

export type FindingReplyResult =
  | { readonly kind: "recorded"; readonly after_row: number }
  | { readonly kind: "refused"; readonly why: string };

/** The input of `Store.waiveFinding`. `caller_role` is `DEVD_ROLE`, or null for the owner. */
export const WaiveFindingInput = z.strictObject({
  card: z.string().min(1),
  finding: z.string().min(1),
  reason: z.string(),
  caller_role: z.string().min(1).nullable(),
  session_id: z.string().min(1).nullable(),
  /** A TL waiver needs the four below; the owner's form ignores them. */
  evidence: z.string().optional(),
  check_cmd: z.string().optional(),
  check_output: z.string().optional(),
  check_exit: z.number().int().nullable().optional(),
});
export type WaiveFindingInput = z.infer<typeof WaiveFindingInput>;

export type WaiveResult =
  | {
      readonly kind: "waived";
      readonly passed: { readonly base_commit: string; readonly head_tree: string } | null;
    }
  | { readonly kind: "refused"; readonly why: string };

export type RecheckResult =
  | {
      readonly kind: "rechecked";
      readonly passed: { readonly base_commit: string; readonly head_tree: string } | null;
    }
  | { readonly kind: "refused"; readonly why: string };

/** Why a caller may not waive a finding, or null. No role and no session is the owner. */
function waiverRoleRefusal(role: string | null, session: string | null): string | null {
  if (role === null) {
    return session === null ? null : "a session with no role cannot waive a finding; ask the TL";
  }
  if (mayActAs(role, "tl")) return null;
  const who = role === "engineer" ? "an Engineer" : `a session with role ${role}`;
  return `${who} cannot waive a finding; ask the TL`;
}

/** The quoted text of `<file>:<line> <quoted text>` evidence, or null when it is malformed. */
export function evidenceQuote(evidence: string): string | null {
  const m = /^[^\s:]+:\d+ (.*)$/s.exec(evidence);
  const quoted = m?.[1] ?? "";
  return quoted.trim() === "" ? null : quoted;
}

/** The longest reason a waiver takes. */
const WAIVER_REASON_MAX = 500;

export const SessionRole = z.enum([
  "em",
  "operator",
  "tl",
  "engineer",
  "groomer",
  "planner",
  "retro",
]);
export type SessionRole = z.infer<typeof SessionRole>;

/**
 * A session's state. `running` and `waiting-in-hook` hold a slot; `gone` means the
 * process has ended; `unreachable` means devd cannot tell, and it holds no slot.
 */
const SessionState = z.enum(["running", "waiting-in-hook", "gone", "unreachable"]);

/** Why devd ended a session. A gone session without one ended by itself. */
/** The runtime of a local placeholder session row, held until the real row replaces it. */
export const PENDING_ROW_RUNTIME = "pending";

export const ExitReason = z.enum(["done", "stop", "wall-time", "blocked", "idle", "ended"]);
export type ExitReason = z.infer<typeof ExitReason>;

/** The main conversation's token usage, in the columns the cards table uses. */
export const SessionUsage = z.strictObject({
  input_tokens: z.number().int().nonnegative(),
  cache_read_tokens: z.number().int().nonnegative(),
  cache_creation_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
});
export type SessionUsage = z.infer<typeof SessionUsage>;

/** The token counts of the turns in one bucket. */
export const BucketTokens = z.strictObject({
  turns: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  cache_read_tokens: z.number().int().nonnegative(),
  cache_creation_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
});
export type BucketTokens = z.infer<typeof BucketTokens>;

/** The bucket table of one session: every one of the twelve names is required. */
export const SessionBuckets = z.strictObject({
  verify: BucketTokens,
  review: BucketTokens,
  ship: BucketTokens,
  pmv: BucketTokens,
  "test-run": BucketTokens,
  git: BucketTokens,
  devd: BucketTokens,
  wait: BucketTokens,
  other: BucketTokens,
  file: BucketTokens,
  "other-tool": BucketTokens,
  "no-tool": BucketTokens,
});
export type SessionBuckets = z.infer<typeof SessionBuckets>;

/** The stop counts of one card. */
export interface CardStops {
  blocks: number;
  resumes: number;
  owner_prompts: number;
}
/** The twelve bucket names, in schema order. */
export const BUCKET_NAMES = SessionBuckets.keyof().options;

/**
 * One role session devd started. The name (`em`, `tl:<project>`, `eng:<card>`) is unique
 * among live sessions, so the per-card, per-project and EM limits hold in the schema
 * too. `handle` is the runner's own reference to the session. `resumed_at` is the last
 * successful resume; `exit_reason` is set only on a gone session that devd ended. The
 * token fields are the usage last read from the transcript, null before the first read;
 * `final_usage_at` is when a gone session's usage was read for the last time, null until
 * that read succeeds.
 */
export const SessionRow = z.strictObject({
  repo_key: z.string().min(1).optional(),
  clone_root: z.string().min(1).optional(),
  session_id: z.string().min(1),
  name: z.string().min(1),
  role: SessionRole,
  card_id: z.string().min(1).nullable(),
  project: z.string().min(1).nullable(),
  machine: z.string().min(1),
  runtime: z.string().min(1),
  handle: z.string().min(1),
  cwd: z.string().min(1),
  status: SessionState,
  /** The stored state and its reason; `moveSession` writes them, and `seq` counts the moves. */
  state: SessionLevel,
  substate: SessionSubstate,
  seq: z.number().int().positive(),
  started_at: z.number().int().nonnegative(),
  resumed_at: epochMs,
  final_usage_at: epochMs,
  exit_reason: ExitReason.nullable(),
  input_tokens: tokenCount,
  cache_read_tokens: tokenCount,
  cache_creation_tokens: tokenCount,
  output_tokens: tokenCount,
  blocks_in_row: z.number().int().nonnegative(),
  idle_since: epochMs,
  auto_resumes: z.number().int().nonnegative(),
  nudges_in_attempt: z.number().int().nonnegative(),
  stopping_since: epochMs,
  unreachable_error: z.string().nullable(),
  power_state: z.string().nullable(),
  last_activity_at: epochMs,
  liveness: z.string().nullable(),
  unreachable_since: epochMs,
  unreachable_from: z.enum(["running", "waiting-in-hook"]).nullable(),
  /** The caller that stopped the current attempt (`owner` or a session id), and the reason. */
  stop_actor: z.string().nullable().optional(),
  stop_reason: z.string().nullable().optional(),
  /** The wait the Engineer stated with `devd waiting`; null: none. */
  wait_reason: z.string().nullable().optional(),
  wait_started_at: epochMs.optional(),
  wait_minutes: z.number().int().positive().nullable().optional(),
  /** The condition that ends the wait early (`devd waiting --until`); null: none. */
  wait_until: z.string().nullable().optional(),
  /** The minutes of renewals for `wait_total_reason`; restarts when the reason changes. */
  wait_total_reason: z.string().nullable().optional(),
  wait_total_minutes: z.number().int().nonnegative().nullable().optional(),
  /** The tools and the model a spawn chose for an Engineer. Unset: none. */
  extra_tools: z.array(z.string().min(1)).optional(),
  launch_model: z.string().min(1).optional(),
  launch_runner: z.enum(["claude", "codex"]).optional(),
  launch_provider: z.string().min(1).optional(),
  native_session_id: z.uuid().optional(),
  /**
   * The id of the Claude conversation the session runs, when a restart after a context-limit
   * stop made a new one. The transcript and `--resume` use it; the unit keeps `session_id`.
   */
  conversation_id: z.uuid().optional(),
  /** True for the Tester of a tests-first card. Unset: not a Tester. */
  tester: z.literal(true).optional(),
  /** True for the verifier of a landed card. Unset: not a verifier. */
  verifier: z.literal(true).optional(),
});
export type SessionRow = z.infer<typeof SessionRow>;

/**
 * A `sessions` row as the table holds it. `secret_hash` is read only by the secret check, so
 * a session row everywhere else leaves it out.
 */
const SessionColumns = SessionRow.extend({
  secret_hash: z.string().min(1).nullable(),
  repo_key: z.string().min(1).nullable().optional(),
  clone_root: z.string().min(1).nullable().optional(),
  extra_tools: z.string().min(1).nullable().optional(),
  launch_model: z.string().min(1).nullable().optional(),
  launch_runner: SessionRow.shape.launch_runner.nullable(),
  launch_provider: SessionRow.shape.launch_provider.nullable(),
  native_session_id: SessionRow.shape.native_session_id.nullable(),
  conversation_id: SessionRow.shape.conversation_id.nullable().optional(),
  native_start_hash: z.string().nullable().optional(),
  tester: z
    .union([z.literal(1), z.literal(0)])
    .nullable()
    .optional(),
  verifier: z
    .union([z.literal(1), z.literal(0)])
    .nullable()
    .optional(),
});

function sessionRowOf(raw: unknown): SessionRow {
  const {
    secret_hash: _hash,
    repo_key,
    clone_root,
    extra_tools,
    launch_model,
    launch_runner,
    launch_provider,
    native_session_id,
    conversation_id,
    native_start_hash: _nativeStartHash,
    tester,
    verifier,
    ...row
  } = SessionColumns.parse(raw);
  return {
    ...row,
    ...(repo_key == null ? {} : { repo_key }),
    ...(clone_root == null ? {} : { clone_root }),
    ...(extra_tools == null
      ? {}
      : { extra_tools: z.array(z.string().min(1)).parse(JSON.parse(extra_tools)) }),
    ...(launch_model == null ? {} : { launch_model }),
    ...(launch_runner == null ? {} : { launch_runner }),
    ...(launch_provider == null ? {} : { launch_provider }),
    ...(native_session_id == null ? {} : { native_session_id }),
    ...(conversation_id == null ? {} : { conversation_id }),
    ...(tester === 1 ? { tester: true } : {}),
    ...(verifier === 1 ? { verifier: true } : {}),
  };
}

/** What devd knows of a session it cannot reach. A null fact keeps the stored one. */
export type UnreachableFacts = {
  readonly error: string;
  readonly power_state: string | null;
  readonly last_activity_at: number | null;
  readonly liveness: string | null;
};

/**
 * A session as spawn records it: not yet resumed, ended or measured. The fields that are not
 * plain columns (the repository and the launch choice) are extra arguments of `insertSession`,
 * so this type stays a set of sqlite bindings.
 */
const NewSession = SessionRow.omit({
  state: true,
  substate: true,
  seq: true,
  repo_key: true,
  clone_root: true,
  extra_tools: true,
  launch_model: true,
  launch_runner: true,
  launch_provider: true,
  native_session_id: true,
  conversation_id: true,
  tester: true,
  verifier: true,
  resumed_at: true,
  final_usage_at: true,
  exit_reason: true,
  input_tokens: true,
  cache_read_tokens: true,
  cache_creation_tokens: true,
  output_tokens: true,
  blocks_in_row: true,
  idle_since: true,
  auto_resumes: true,
  nudges_in_attempt: true,
  unreachable_error: true,
  power_state: true,
  last_activity_at: true,
  liveness: true,
  unreachable_since: true,
  unreachable_from: true,
  stopping_since: true,
  stop_actor: true,
  wait_reason: true,
  wait_started_at: true,
  wait_minutes: true,
  wait_until: true,
  wait_total_reason: true,
  wait_total_minutes: true,
  stop_reason: true,
});
export type NewSession = z.infer<typeof NewSession>;

/** What a launch or resume asked for; unset fields are stored as null. */
export type SegmentSettings = {
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly devd_version?: string | null;
  /** When the launch began, epoch ms. Default: now. */
  readonly at?: number;
};

/** One assistant message read from a transcript, with its own time and model. */
export type SegmentMessage = {
  readonly id: string;
  readonly model: string | null;
  /** Epoch ms of the message's timestamp. */
  readonly at: number;
  readonly usage: SessionUsage;
  /** The tool that ran the turn (`claude`, `codex`), and its CLI version when the line has one. */
  readonly tool?: string | undefined;
  readonly cli_version?: string | null | undefined;
  /** Whether the message calls a tool: false marks a completed model turn. Absent when the reader does not say. */
  readonly calls_tool?: boolean | undefined;
  /** The command of a background Bash call the message starts; null when it starts none. */
  readonly background?: string | null | undefined;
  /** True when a user prompt follows this message in the transcript, so its turn is not the last. */
  readonly prompted_after?: boolean | undefined;
};

/**
 * What a transcript measure folded from one file for one message id, or for one entry with no
 * id (`named` false, keyed by its byte offset): the usage of its last usage entry, the bucket of
 * its first entry with a tool call, and the time, model and usage of its last timed entry.
 */
export type TranscriptEntry = {
  readonly path: string;
  readonly key: string;
  readonly named: boolean;
  readonly usage: SessionUsage | null;
  readonly bucket: string | null;
  readonly timed: {
    readonly at: number;
    readonly model: string | null;
    readonly usage: SessionUsage;
    readonly version?: string | null | undefined;
  } | null;
};

/** One transcript file a measure read: its inode and the offset just past its last newline. */
export type TranscriptFileState = {
  readonly path: string;
  readonly ino: number;
  readonly offset: number;
};

/** What the previous measures of a session stored, and the revision they reached. */
export type TranscriptState = {
  readonly revision: number;
  readonly files: readonly TranscriptFileState[];
  readonly entries: readonly TranscriptEntry[];
};

/**
 * What a measure stores: every current file, the paths whose rows are dropped first (a file
 * that is gone, replaced or shorter), and the rows it changed. `revision` is the one it read.
 */
export type TranscriptStage = {
  readonly revision: number;
  readonly files: readonly TranscriptFileState[];
  readonly cleared: readonly string[];
  readonly upserts: readonly TranscriptEntry[];
};

/** The bound values of a folded entry's timed part; all null when it has none. */
function timedParams(t: TranscriptEntry["timed"]) {
  return {
    at: t?.at ?? null,
    model: t?.model ?? null,
    version: t?.version ?? null,
    ti: t?.usage.input_tokens ?? null,
    tcr: t?.usage.cache_read_tokens ?? null,
    tcc: t?.usage.cache_creation_tokens ?? null,
    to: t?.usage.output_tokens ?? null,
  };
}

const TranscriptEntryRow = z.strictObject({
  path: z.string(),
  named: z.number().int(),
  entry_key: z.string(),
  input_tokens: z.number().int().nullable(),
  cache_read_tokens: z.number().int().nullable(),
  cache_creation_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
  tool_bucket: z.string().nullable(),
  timed_at: z.number().int().nullable(),
  timed_model: z.string().nullable(),
  timed_version: z.string().nullable(),
  timed_input_tokens: z.number().int().nullable(),
  timed_cache_read_tokens: z.number().int().nullable(),
  timed_cache_creation_tokens: z.number().int().nullable(),
  timed_output_tokens: z.number().int().nullable(),
});

function entryOfRow(r: z.infer<typeof TranscriptEntryRow>): TranscriptEntry {
  const usage =
    r.input_tokens === null
      ? null
      : {
          input_tokens: r.input_tokens,
          cache_read_tokens: r.cache_read_tokens ?? 0,
          cache_creation_tokens: r.cache_creation_tokens ?? 0,
          output_tokens: r.output_tokens ?? 0,
        };
  const timed =
    r.timed_at === null
      ? null
      : {
          at: r.timed_at,
          model: r.timed_model,
          version: r.timed_version,
          usage: {
            input_tokens: r.timed_input_tokens ?? 0,
            cache_read_tokens: r.timed_cache_read_tokens ?? 0,
            cache_creation_tokens: r.timed_cache_creation_tokens ?? 0,
            output_tokens: r.timed_output_tokens ?? 0,
          },
        };
  return {
    path: r.path,
    key: r.entry_key,
    named: r.named === 1,
    usage,
    bucket: r.tool_bucket,
    timed,
  };
}

/** The tokens counted into one segment, for one model. */
const SegmentModelTokens = SessionUsage.extend({ model: z.string().nullable() });
export type SegmentModelTokens = z.infer<typeof SegmentModelTokens>;

/** One counted turn of a session: its own model, tool and CLI version, and its four token counts. */
const TurnRow = SessionUsage.extend({
  /** The turn's identity in its session: a repeated read of it is counted once. */
  message_id: z.string(),
  model: z.string().nullable(),
  tool: z.string().nullable(),
  cli_version: z.string().nullable(),
  at: z.number().int(),
});
export type TurnRow = z.infer<typeof TurnRow>;

const TurnDay = TurnRow.omit({ cli_version: true, message_id: true }).extend({
  session_id: z.string(),
});
export type TurnDay = z.infer<typeof TurnDay>;

const FirstModelTurn = z.object({
  model: z.string(),
  tool: z.string().nullable(),
  at: z.number().int(),
});
export type FirstModelTurn = z.infer<typeof FirstModelTurn>;

/** One launch or resume of a session: when, for whom, and the settings it asked for. */
const SegmentRow = z.strictObject({
  segment_id: z.number().int(),
  session_id: z.string(),
  started_at: z.number().int(),
  role: z.string(),
  card_id: z.string().nullable(),
  project: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  devd_version: z.string().nullable(),
  model_mismatch: z.number().int().nonnegative(),
});
export type SegmentRow = z.infer<typeof SegmentRow>;

/** The worktree `devd spawn` made for an Engineer's card on a machine. */
export const WorktreeRow = z.strictObject({
  clone_root: z.string().min(1).optional(),
  retained: z.boolean().optional(),
  /** Which repo of the card the worktree is of. Absent on a one-repo card. */
  repo_key: z.string().min(1).optional(),
  card_id: z.string().min(1),
  machine: z.string().min(1),
  path: z.string().min(1),
  branch: z.string().min(1),
  created_at: z.number().int().nonnegative(),
});
export type WorktreeRow = z.infer<typeof WorktreeRow>;

const WorktreeColumns = WorktreeRow.extend({
  clone_root: z.string().nullable(),
  retained: z.number().int().min(0).max(1),
  repo_key: z.string(),
});
/**
 * Worktree rows of one card and machine, the primary first. The '' row comes first, then the
 * rows in membership order, then the rows with no membership.
 */
const WORKTREES_IN_ORDER = `SELECT w.* FROM worktrees w
  LEFT JOIN card_repos r ON r.card_id = w.card_id AND r.repo_key = w.repo_key
  WHERE w.card_id = $card AND w.machine = $machine
  ORDER BY w.repo_key <> '', r.position IS NULL, r.position, w.repo_key`;

/** One repo of a card for `setCardRepos`. The position defaults to the place in the list. */
export const CardRepoEntry = z.strictObject({
  repo_key: z.string().min(1),
  clone_root: z.string().min(1),
  position: z.number().int().nonnegative().optional(),
});
export type CardRepoEntry = z.infer<typeof CardRepoEntry>;

/** Why `setCardRepos` refused a membership. */
export type CardReposError =
  | { readonly kind: "duplicate-key"; readonly repo_key: string }
  | { readonly kind: "duplicate-position"; readonly position: number }
  | { readonly kind: "same-clone"; readonly clone_root: string; readonly repo_keys: string[] }
  | { readonly kind: "after-verdict"; readonly card: string };

function worktreeRowOf(raw: unknown): WorktreeRow {
  const { clone_root, retained, repo_key, ...row } = WorktreeColumns.parse(raw);
  return {
    ...row,
    ...(repo_key === "" ? {} : { repo_key }),
    ...(clone_root === null ? {} : { clone_root }),
    ...(retained === 1 ? { retained: true } : {}),
  };
}

/** The power state devd last recorded for a machine. */
export const MachinePowerRow = z.strictObject({
  machine: z.string().min(1),
  state: z.enum(["running", "stopping", "stopped"]),
  changed_at: z.number().int().nonnegative(),
  idle_polls: z.number().int().nonnegative(),
  /** Start of the current idle stretch. Absent or null when the machine is not known idle. */
  idle_since: z.number().int().nonnegative().nullable().optional(),
  /** Time of the last idle look with the answer busy; the sweep pauses its looks after it. */
  busy_at: z.number().int().nonnegative().nullable().optional(),
});
export type MachinePowerRow = z.infer<typeof MachinePowerRow>;

/** A power row as read; `busy_at` is present only while it holds a time. */
function readMachinePower(row: unknown): MachinePowerRow {
  const { busy_at, ...rest } = MachinePowerRow.parse(row);
  return busy_at === null || busy_at === undefined ? rest : { ...rest, busy_at };
}

/** The stopper that owns a machine recorded `stopping`. */
export const MachineStopRow = z.strictObject({
  machine: z.string().min(1),
  stopper: z.string().min(1),
  lease_until: z.number().int().nonnegative(),
  /** When the stop call ended without effect; null while it may still run. */
  ended_at: z.number().int().nonnegative().nullable(),
});
export type MachineStopRow = z.infer<typeof MachineStopRow>;

/** What `beginMachineStop` did: it wrote `stopping`, or why it left the machine alone. */
export type BeginStop = "marked" | "changed" | "spawn-in-flight";

/**
 * What an Engineer's own `devd done` hands to the detached call that stops its session:
 * bound to the session, to the attempt that was running and to the form asked for.
 */
export const HandoffRow = z.strictObject({
  handoff_id: z.string().min(1),
  card_id: z.string().min(1),
  session_id: z.string().min(1),
  /** The session's attempt when the handoff was made: see `Store.sessionAttempt`. */
  attempt: z.number().int().nonnegative(),
  form: z.enum(["done", "blocked"]),
  /** The card's latest `card.done` or `card.blocked` event when the handoff was made. */
  event_id: z.number().int().positive(),
  created_at: z.number().int().nonnegative(),
  used_at: z.number().int().nonnegative().nullable(),
});
export type HandoffRow = z.infer<typeof HandoffRow>;

export const EventKind = z.string().regex(EVENT_KIND, "kind is lowercase words, optionally dotted");
export const EventData = z.record(z.string(), z.json());

/** The fields of a `session.resume` event that name who resumed the session, and the stop it answers. */
function resumeFields(
  who: { readonly by: string; readonly rule?: string; readonly stopId?: number } | undefined,
): Record<string, string | number> {
  if (who === undefined) return {};
  return {
    by: who.by,
    ...(who.rule === undefined ? {} : { rule: who.rule }),
    ...(who.stopId === undefined ? {} : { stop: who.stopId }),
  };
}

/** The identity a `card.landed` event holds; null fields on an event of the legacy shape. */
const LandedIdentity = z.object({
  seq: z.number().int().positive(),
  commit: z.string().nullable().default(null),
  repo: z.string().min(1).optional(),
  project: z.string().min(1).optional(),
  repos: z
    .array(z.strictObject({ repo_key: z.string(), commit_sha: z.string() }))
    .nullable()
    .default(null),
});

/** The landing commit of a card and the `seq` of its newest landing. */
export type AdoptedLanding = { readonly commit: string; readonly seq: number };

export type LandingSource = { readonly repo: string; readonly project?: string | undefined };

function changedLandingSource(previous: NewestLanding, next: LandingSource | null): boolean {
  return (
    next !== null &&
    ((previous.repo !== undefined && previous.repo !== next.repo) ||
      (previous.project !== undefined &&
        next.project !== undefined &&
        previous.project !== next.project))
  );
}

/** The `seq` a `card.landed` event holds, or undefined. */
function seqOf(e: EventRow | null): number | undefined {
  return typeof e?.data.seq === "number" ? e.data.seq : undefined;
}

/** The answer of a write that carried a landing `seq` the card has moved past. */
export type Superseded = { readonly superseded: true };

/** The newest `card.landed` of a card, as `Store.newestLanding` returns it. */
export type NewestLanding = z.infer<typeof LandedIdentity> & {
  readonly id: number;
  readonly at: number;
};

/** The file named as the writer in the outcome events; docs/outcome-events.md lists them. */
const OUTCOME_WRITER = "src/core/store.ts";

/** The most asks in one answerer batch, and the longest ask text it takes. */
const ANSWER_BATCH_MAX = 10;
const ANSWER_TEXT_MAX = 4000;

/** The claims an ask gets from the ask worker before it is left open for a person. */
export const ASK_WORKER_ATTEMPTS = 3;
/** The `ask.apply-skipped` reasons of a worker that judged an ask: it is not judged again. */
export const DECLINED_REASONS: readonly string[] = [
  "no decision settles the ask",
  "the answer has no valid quote",
];

/** One model call of an ask worker, as the `ask.call` event stores it. */
export type AskCall = {
  readonly ask: number;
  readonly kind: string;
  readonly input_hash: string;
  readonly outcome: "ok" | "error";
  readonly answer: string | null;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cache_read_tokens: number | null;
  readonly cache_write_tokens: number | null;
  readonly model: string | null;
  readonly attempt: number;
  readonly error?: string;
};

/** Throws unless `recipient` is `em`, `ops` or `tl:<project>`. */
function answererRecipient(recipient: string): void {
  if (recipient !== "em" && recipient !== "ops" && !/^tl:[^\s:]+$/.test(recipient)) {
    throw new RangeError(`the answerer takes em, ops or tl:<project>, not ${recipient}`);
  }
}

/** The ask line of a verifier that cannot check a criterion; the shadow answerer matches it. */
export const CANNOT_CHECK_LINE =
  /^card ([A-Z][A-Z0-9]*-\d+), criterion (\d+): cannot check it; missing ([^:\n]+):/;
/** How far back the shadow answerer looks for an ask. */
const SHADOW_WINDOW_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One ask the shadow answerer may take. */
export type ShadowAsk = {
  readonly id: number;
  readonly from: string;
  readonly recipient: string;
  readonly text: string;
  readonly card: string;
  readonly criterion: string;
  readonly missing: string;
};

/** The input of `Store.recordOutcome`. */
export type OutcomeRequest = {
  readonly outcome_id: string;
  readonly card: string;
  readonly session_id: string | null;
  readonly attempt: number | null;
  /** `held`: a landed card whose post-merge check does not hold yet; its session exits `done`. */
  readonly form: "done" | "held" | "blocked";
  readonly data: Record<string, z.core.util.JSONType>;
  readonly reason: "done" | "blocked";
};

/** The event each outcome form records. */
const OUTCOME_EVENT: Readonly<Record<OutcomeRequest["form"], string>> = {
  done: "card.done",
  held: "card.held",
  blocked: "card.blocked",
};

/** JSON text with the keys sorted at every level. */
function canonicalJson(v: z.core.util.JSONType): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const parts = Object.entries(v)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(v);
}

/** The result of `claimPmvWaiver`. */
export type PmvWaiverClaim =
  | { readonly kind: "claimed"; readonly commit: string }
  | { readonly kind: "already"; readonly commit: string }
  /** The waiver exists and its follow-up cleanup did not finish; `reason` is the stored one. */
  | {
      readonly kind: "resume";
      readonly commit: string;
      readonly reason: string;
      readonly by: string;
      readonly owner_order: boolean;
      readonly decision?: string;
    }
  | { readonly kind: "refused"; readonly why: string };

/** The rows the recent-event lookup may match: the events of one card, through the card index. */
export const RECENT_CARD_EVENT_WHERE = `json_valid(data) AND json_extract(data, '$.card') = $card AND kind = $kind
    AND at > $since AND ($commit IS NULL OR json_extract(data, '$.commit') = $commit)`;

/** The recent-event lookup of `Store.hasRecentCardEvent`: newest first, one row at most. */
export const RECENT_CARD_EVENT_SQL = `SELECT id FROM events WHERE ${RECENT_CARD_EVENT_WHERE} ORDER BY id DESC LIMIT 1`;

export const EventRow = z.strictObject({
  id: z.number().int().positive(),
  at: z.number().int().nonnegative(),
  kind: EventKind,
  data: z.string().transform((text, ctx) => {
    const parsed = EventData.safeParse(JSON.parse(text));
    if (parsed.success) return parsed.data;
    ctx.addIssue({ code: "custom", message: "event data is not a JSON object" });
    return z.NEVER;
  }),
});
export type EventRow = z.infer<typeof EventRow>;

/**
 * The zod parse of event rows, used only when a row fails the hand check. `rows` counts the
 * rows it parsed in this process; a test spies on its methods.
 */
export const eventRowZod = {
  rows: 0,
  parse(rows: unknown[]): EventRow[] {
    eventRowZod.rows += rows.length;
    return z.array(EventRow).parse(rows);
  },
  parseOne(row: unknown): EventRow {
    eventRowZod.rows += 1;
    return EventRow.parse(row);
  },
};

/** Event rows as `z.array(EventRow)` parses them: by hand when every row passes, else by zod. */
export function parseEventRows(rows: unknown[]): EventRow[] {
  const out: EventRow[] = [];
  for (const row of rows) {
    const e = fastEventRow(row);
    if (e === null) return eventRowZod.parse(rows);
    out.push(e);
  }
  return out;
}

/** One event row as `EventRow` parses it. */
export function parseEventRow(row: unknown): EventRow {
  return fastEventRow(row) ?? eventRowZod.parseOne(row);
}

/** Fields of an event's data and the value each must equal. */
export type EventMatch = Readonly<Record<string, string | number>>;

const MATCH_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** True when SQL equality on the stored JSON gives the same answer as `===` in code. */
function sqlExact(v: string | number): boolean {
  return typeof v === "string" ? v.isWellFormed() : Number.isSafeInteger(v);
}

/** The SQL test of `match`, or null when a value cannot be matched exactly in SQL. */
type MatchSql = { readonly where: string; readonly values: readonly (string | number)[] };

function matchSql(match: EventMatch): MatchSql | null {
  const fields = Object.keys(match);
  if (fields.length === 0) throw new Error("an event match needs at least one field");
  for (const f of fields) {
    if (!MATCH_FIELD.test(f)) throw new Error(`not an event field name: ${f}`);
    const v = match[f];
    if (typeof v !== "string" && (typeof v !== "number" || !Number.isFinite(v)))
      throw new Error(`event match ${f} is not a string or a finite number`);
  }
  const values = Object.values(match);
  if (!values.every(sqlExact)) return null;
  return {
    // A text `key` is read from the stored column, which `events_kind_key` indexes.
    where: Object.entries(match)
      .map(([f, v]) =>
        f === "key" && typeof v === "string" ? "ev_key = ?" : `json_extract(data, '$.${f}') = ?`,
      )
      .join(" AND "),
    values,
  };
}

/** One kind or several, each checked. */
const kindList = (kinds: string | readonly string[]): string[] =>
  (typeof kinds === "string" ? [kinds] : kinds).map((k) => EventKind.parse(k));

/** True when each field of `match` equals the event's own, by `===`. */
export function eventMatches(e: EventRow, match: EventMatch): boolean {
  for (const [f, v] of Object.entries(match)) if (e.data[f] !== v) return false;
  return true;
}

/** The bound of `eventsOfKind`: ids above `after`, times at or after `since`. */
export type EventBound = { readonly after?: number; readonly since?: number };

/** Ids below `below` and above `above`; a missing side is open. */
type IdRange = { readonly below?: number; readonly above?: number };

/** The index on kind and field of each field that has one (`key` has its own column index). */
const KIND_FIELD_INDEX: ReadonlyMap<string, string> = new Map([
  ["card", "events_kind_card_connection"],
  ["session", "events_kind_session"],
  ["project", "events_kind_project"],
  ["message", "events_kind_message"],
  ["notice", "events_kind_notice"],
]);

/**
 * The index on kind and field that serves `where`, as an `INDEXED BY` clause, or "". Without
 * it the order by id lets SQLite take `events_by_card`, which parses every event of the card.
 * A match on a field with no such index keeps the plan SQLite picks, and so does a match on `key`.
 */
function kindFieldIndexClause(where: string): string {
  if (where.includes("ev_key")) return "";
  for (const m of where.matchAll(/json_extract\(data, '\$\.(\w+)'\) = \?/g)) {
    const index = KIND_FIELD_INDEX.get(m[1] ?? "");
    if (index !== undefined) return ` INDEXED BY ${index}`;
  }
  return "";
}

/**
 * The candidate read of the key reads: one kind, the fields of the match by `where`, the ids
 * in `range`, `limit` rows by id in `order`. `json_valid(data)` lets the partial field indexes
 * serve it. The parameters are the kind, the match values, then `below` and `above` when set.
 */
export function eventCandidateSql(
  where: string,
  order: "oldest" | "newest",
  range: IdRange,
  limit: number,
): string {
  const below = range.below === undefined ? "" : " AND id < ?";
  const above = range.above === undefined ? "" : " AND id > ?";
  return `SELECT id, at, kind, data FROM events${kindFieldIndexClause(where)} WHERE kind = ? AND json_valid(data) AND ${where}${below}${above}
    ORDER BY id ${order === "newest" ? "DESC" : "ASC"} LIMIT ${limit}`;
}

/**
 * The read of `eventsOfKind`. With `since`, the literal `at >= 0` lets the partial
 * `events_kind_at` index serve it; no other read names that term, so the index does not take
 * the plan of a read another index serves better.
 */
export function eventsOfKindSql(kinds: number, after: boolean, since: boolean): string {
  const marks = Array.from({ length: kinds }, () => "?").join(", ");
  const above = after ? " AND id > ?" : "";
  const from = since ? " AND at >= 0 AND at >= ?" : "";
  return `SELECT id, at, kind, data FROM events WHERE kind IN (${marks})${above}${from} ORDER BY id`;
}

/** The read of `hasCardDone`: the kind and card indexes serve each part. */
export const HAS_CARD_DONE_SQL = `SELECT 1 AS found FROM events
         WHERE kind = 'card.done' AND json_extract(data, '$.card') = $card
           AND id > COALESCE((SELECT MAX(id) FROM events INDEXED BY events_kind_card_connection
             WHERE kind = 'card.landed' AND json_valid(data)
               AND json_extract(data, '$.card') = $card), 0)
           AND id > COALESCE((SELECT MAX(id) FROM events INDEXED BY events_kind_card_connection
             WHERE kind IN ('verify.sent-back', 'verify.reopened') AND json_valid(data)
               AND json_extract(data, '$.card') = $card), 0)
           AND id > COALESCE((SELECT MAX(id) FROM events INDEXED BY events_kind_card_connection
             WHERE kind = 'card.moved' AND json_valid(data)
               AND json_extract(data, '$.card') = $card
               AND json_extract(data, '$.from') = 'done'), 0)
         LIMIT 1`;

/** The read of `trackerCardRow`: the last row of the card by connection. */
export const TRACKER_CARD_ROW_SQL =
  "SELECT * FROM tracker_cards WHERE linear_id = ? ORDER BY connection DESC LIMIT 1";

/** The highest event id, where a newest-first walk starts. */
export const MAX_EVENT_ID_SQL = "SELECT COALESCE(MAX(id), 0) AS id FROM events";

/** The rows one page of `eachEventNewestFirst` reads. */
const EVENT_PAGE = 50;

/** The read methods each `events_read` count is kept under. */
export type EventReadCounts = { readonly total: number; readonly methods: Record<string, number> };

/**
 * The event rows each read method fetched in this process. The count is for the process, not
 * one store: a poll stage such as the tick opens its own store, and its reads count too.
 */
const EVENT_READS = new Map<string, number>();

function countEventRows(method: string, rows: number): void {
  EVENT_READS.set(method, (EVENT_READS.get(method) ?? 0) + rows);
}

/** The event rows the reads of every store in this process fetched, in all and by method. */
export function eventReadCounts(): EventReadCounts {
  const methods = Object.fromEntries(EVENT_READS);
  let total = 0;
  for (const n of EVENT_READS.values()) total += n;
  return { total, methods };
}

/** A tell that nothing has read for this long is expired and leaves the inbox. */
const TELL_TTL_MS = 24 * 60 * 60 * 1000;
/** True for a message `m` that is not expired; `$cutoff` is the oldest live top-level `message`. */
const LIVE_MESSAGE_SQL = `NOT (m.type = 'message' AND m.reply_to IS NULL AND m.created_at <= $cutoff)
  AND NOT (m.type = 'message' AND m.reply_to IS NULL AND m.from_addr = 'poll' AND EXISTS (
    SELECT 1 FROM messages n
    WHERE n.type = 'message' AND n.reply_to IS NULL AND n.from_addr = 'poll' AND n.to_addr = m.to_addr
      AND n.text = m.text AND n.id > m.id))`;

/** A message to the owner is pointed at only while it is younger than this. */
export const OWNER_POINTER_WINDOW_MS = 24 * 60 * 60 * 1000;

/** With `$strict`, a row to `owner` is open (no `closed_at`, no reply) and created at or after `$recent`. */
const OWNER_OPEN_RECENT_SQL = `($strict = 0 OR m.to_addr <> 'owner' OR (
    m.closed_at IS NULL AND m.created_at >= $recent
    AND NOT EXISTS (SELECT 1 FROM messages q WHERE q.reply_to = m.id)
    AND NOT (m.type = 'ask' AND EXISTS (
      SELECT 1 FROM messages r
      WHERE r.id > m.id AND r.to_addr = m.from_addr
        AND (r.from_addr = m.to_addr OR r.from_addr = 'auto:' || m.to_addr)))))`;

const MessageType = z.enum(["message", "ask"]);

/** How soon a message matters. The sender sets it; the tick decides the wake from it. */
export const Urgency = z.enum(["high", "med", "low"]);
export type Urgency = z.infer<typeof Urgency>;

/**
 * One message between the owner and the role sessions. Addresses are `em`, `tl:<project>`,
 * `eng:<card>`, `owner` or a session id, stored as given. `reply_to` is set on a reply,
 * `acked_at` once the receiver has taken the message.
 */
export const MessageRow = z.strictObject({
  id: z.number().int().positive(),
  type: MessageType,
  from_addr: z.string().min(1),
  to_addr: z.string().min(1),
  text: z.string(),
  reply_to: z.number().int().positive().nullable(),
  created_at: z.number().int().nonnegative(),
  acked_at: epochMs,
  /** The owner prompt the answer relays; an id only, never text. */
  owner_prompt_id: z.number().int().positive().nullable().optional(),
  /** The card an ask names (`devd ask --card`); null when it names none. */
  card_id: z.string().nullable().optional(),
  /** When the ask closed, and why; null while it is open and on every other message. */
  closed_at: z.number().int().nonnegative().nullable().optional(),
  close_reason: z.enum(CLOSE_REASONS).nullable().optional(),
  /** The kind, default, deadline, applied time, idempotency key and owner of an ask; null on a legacy row. */
  ask_kind: z.string().nullable().optional(),
  default_text: z.string().nullable().optional(),
  deadline_at: z.number().int().nonnegative().nullable().optional(),
  applied_at: z.number().int().nonnegative().nullable().optional(),
  idempotency_key: z.string().nullable().optional(),
  owner: z.string().nullable().optional(),
  /** The ask worker that holds the ask, until when, and how many times it was claimed. */
  lease_owner: z.string().nullable().optional(),
  lease_until: z.number().int().nonnegative().nullable().optional(),
  attempts: z.number().int().positive().optional(),
  /** The ask an escalation copy was written for; null on every other message. */
  escalated_from: z.number().int().positive().nullable().optional(),
  /** How soon the message matters; `high` on a row stored before the column. */
  urgency: Urgency.optional(),
  /** The kind devd's own code gave the message; null on an older row and on a session's send. */
  message_kind: StoredMessageKind.optional(),
  /** The class a session's send to em named; null on every other row. */
  message_class: z.string().nullable().optional(),
  /** 1 when the table stored the message as read (a record); absent on every other row. */
  quiet: z.literal(1).nullable().optional(),
});
export type MessageRow = z.infer<typeof MessageRow>;

const ASK_COLUMNS = [
  "ask_kind",
  "default_text",
  "deadline_at",
  "applied_at",
  "idempotency_key",
  "owner",
  "lease_owner",
  "lease_until",
];

/** Reads a stored row; a row with no kind has no `message_kind` key, so it reads as it did before. */
function parseMessageRow(row: unknown): MessageRow {
  if (typeof row !== "object" || row === null) return MessageRow.parse(row);
  const rest: Record<string, unknown> = { ...row };
  if (rest.message_kind === null) delete rest.message_kind;
  if (rest.quiet === null) delete rest.quiet;
  if (rest.message_class === null) delete rest.message_class;
  // A row that is no typed ask has no ask columns, so it reads as it did before them.
  for (const c of ASK_COLUMNS) if (rest[c] === null) delete rest[c];
  if (rest.attempts === 0) delete rest.attempts;
  return MessageRow.parse(rest);
}

/** The kind of the tell to the TL when an Engineer ends; `how` is devd's own line. */
function engineerExitKind(how: string): MessageKind {
  if (how.startsWith("done")) return "engineer-ended-done";
  return how.startsWith("blocked") ? "engineer-ended-blocked" : "engineer-ended-other";
}

/** What `addMessage` takes. */
export type NewMessage = {
  type: "message" | "ask";
  from: string;
  to: string;
  text: string;
  reply_to?: number;
  /** The card an ask names; stored as given. An ask with none gets the card of its sender's session. */
  card_id?: string | undefined;
  /** Store the message as read: it is listed, but it wakes nobody. */
  acked?: boolean;
  /**
   * Keep a repeat of an answered ask as a new unread ask, and never fold the message into an
   * earlier copy of the same text (an alarm is sent because its state is new).
   */
  keepRepeat?: boolean;
  /** The push class and clearance a sender set on a message to the owner. */
  class?: unknown;
  owner_must_clear?: unknown;
  /** The `--kind` a sender set on a message to the owner. */
  push_kind?: unknown;
  /** An ask to the owner: the action taken when no answer comes, and the wait in ms. */
  owner_default?: { text: string; timeout_ms: number } | undefined;
  /** The kind of an ask: a key of `ASK_KINDS`; an unknown kind is refused. */
  ask_kind?: string | undefined;
  /** A second ask from the same sender with this key stores no row and returns the first id. */
  idempotency_key?: string | undefined;
  /** The ask this escalation copy is written for. */
  escalated_from?: number | undefined;
  /** How soon the message matters; `high` when the sender sets none. */
  urgency?: Urgency | undefined;
  /** The class a send to em names (`owner-decision`, `owner-finding`); stored as given. */
  message_class?: string | undefined;
  /** An id the transport gave this input (a Telegram update): such a message is never a repeat. */
  external_id?: number | undefined;
};

/** Why an answer or an ack was refused; nothing is changed. */
export type MessageRefusal =
  | { readonly kind: "unknown"; readonly id: number }
  | { readonly kind: "not-an-ask"; readonly id: number }
  | { readonly kind: "not-yours"; readonly id: number }
  | { readonly kind: "bad-owner-prompt"; readonly prompt_id: number };

/** What `clearInbox` acked: the count, the oldest `created_at`, the acked and the kept ids. */
export type ClearedInbox = {
  readonly count: number;
  readonly oldest_at: number | null;
  readonly ids: number[];
  readonly kept: number[];
};

/** `clearInbox` refuses when a `keep` id is not a pending message of the addresses. */
export type ClearInboxRefusal = { readonly kind: "not-pending"; readonly id: number };

export function describeMessageRefusal(r: MessageRefusal): string {
  switch (r.kind) {
    case "unknown":
      return `no message ${r.id}`;
    case "not-an-ask":
      return `message ${r.id} is not an ask, so it takes no answer`;
    case "not-yours":
      return `message ${r.id} is not addressed to you`;
    case "bad-owner-prompt":
      return `no owner prompt ${r.prompt_id} in your session`;
    default:
      return assertNever(r);
  }
}

export type StoreError =
  | { readonly kind: "schema-too-new"; readonly found: number; readonly supported: number }
  | { readonly kind: "open-failed"; readonly detail: string };

export function describeStoreError(error: StoreError): string {
  switch (error.kind) {
    case "schema-too-new":
      return `the database schema is version ${error.found}, newer than this devd supports (${error.supported}); upgrade devd`;
    case "open-failed":
      return `could not open the database: ${error.detail}`;
    default:
      return assertNever(error);
  }
}

/** A write is refused when the file system of the store file has less free space than this. */
export const DISK_FLOOR_BYTES = 1024 ** 3;

/**
 * A write that would insert a row whose id is not above `max(id)` of its table. Two processes
 * that do not share one WAL index each pick an id from their own view of the file; refusing the
 * write keeps the store unchanged. `table` and `id` name the refused insert.
 */
export class StaleIdError extends Error {
  readonly table: string;
  readonly id: number;
  readonly maxId: number;
  constructor(table: string, id: number, maxId: number) {
    super(`refused a write to ${table} with id ${id}: the table already holds id ${maxId}`);
    this.name = "StaleIdError";
    this.table = table;
    this.id = id;
    this.maxId = maxId;
  }
}

type GuardedTable = "events" | "messages" | "pmv_verdicts";

export class DiskFloorError extends Error {
  constructor(file: string, free: number) {
    super(
      `write refused: ${Math.floor(free / 1024 ** 2)} MiB free on the file system of ${file}, under the floor of 1 GiB; free disk space first`,
    );
    this.name = "DiskFloorError";
  }
}

function fsFreeBytes(path: string): number | null {
  try {
    const fs = statfsSync(path);
    return fs.bavail * fs.bsize;
  } catch {
    return null;
  }
}

const READ_SQL = /^\s*(select|with|explain|pragma\s+[a-z_]+\s*(;|$))/i;

/**
 * Wraps the connection so that every write checks the disk floor first: `run` of a statement
 * that is not a read, and `run` of a prepared statement. Reads
 * pass through. One check point covers every write path of the store.
 */
function guardWrites(
  db: Database,
  check: () => void,
  wrote: (sql: string) => void = () => {},
): Database {
  const wrapStatement = (st: object, sql: string): object =>
    new Proxy(st, {
      get(t, k) {
        const v = Reflect.get(t, k, t);
        if (typeof v !== "function") return v;
        if (k === "run") {
          return (...a: unknown[]) => {
            check();
            try {
              return v.apply(t, a);
            } finally {
              wrote(sql);
            }
          };
        }
        if (k === "get" || k === "all" || k === "values") {
          return (...a: unknown[]) => {
            try {
              return v.apply(t, a);
            } finally {
              if (!READ_SQL.test(sql)) wrote(sql);
            }
          };
        }
        return v.bind(t);
      },
    });
  return new Proxy(db, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (typeof v !== "function") return v;
      if (k === "run") {
        return (sql: string, ...a: unknown[]) => {
          if (!READ_SQL.test(sql)) check();
          try {
            return v.call(t, sql, ...a);
          } finally {
            if (!READ_SQL.test(sql)) wrote(sql);
          }
        };
      }
      if (k === "query" || k === "prepare")
        return (sql: string, ...a: unknown[]) => wrapStatement(v.call(t, sql, ...a), sql);
      return v.bind(t);
    },
  });
}

const UserVersion = z.strictObject({ user_version: z.number().int().nonnegative() });

function readVersion(db: Database): number {
  return UserVersion.parse(db.query("PRAGMA user_version").get()).user_version;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Brings the schema to the latest version. Picking the migrations and running them
 * happen in one write transaction (BEGIN IMMEDIATE takes the write lock first), so two
 * openers never both run the same migration: the second waits, then re-reads the
 * version the first committed. A newer schema is refused inside the transaction,
 * before anything is written, and the rollback leaves the file as it was.
 */
function migrate(db: Database, now: number, ctx: MigrationCtx): Result<void, StoreError> {
  db.run("BEGIN IMMEDIATE");
  try {
    const from = readVersion(db);
    if (from > LATEST_SCHEMA_VERSION) {
      db.run("ROLLBACK");
      return err({ kind: "schema-too-new", found: from, supported: LATEST_SCHEMA_VERSION });
    }
    // A reset `user_version` runs the older migrations again; the triggers of migration 132 would
    // block their column changes, and that migration creates them again.
    if (from < 132) {
      db.run("DROP TRIGGER IF EXISTS messages_close_reason_insert");
      db.run("DROP TRIGGER IF EXISTS messages_close_reason_update");
    }
    for (const m of MIGRATIONS) {
      if (m.version <= from) continue;
      db.run(m.sql);
      m.after?.(db, now, ctx);
      db.run(`PRAGMA user_version = ${m.version}`);
    }
    db.run("COMMIT");
  } catch (e) {
    if (db.inTransaction) db.run("ROLLBACK");
    throw e;
  }
  ensureIndexes(db);
  return ok(undefined);
}

/**
 * Creates each migration index that is missing, one transaction per index. An index that a
 * peer's write lock holds back past the busy timeout is left for the next open: the reads
 * it serves still work without it.
 */
function ensureIndexes(db: Database): void {
  const wanted = MIGRATIONS.flatMap((m) => m.indexes ?? []);
  if (wanted.length === 0) return;
  const have = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name),
  );
  for (const index of wanted) {
    if (have.has(index.name)) continue;
    try {
      db.run("BEGIN IMMEDIATE");
      db.run(index.sql);
      db.run("COMMIT");
    } catch (e) {
      if (db.inTransaction) db.run("ROLLBACK");
      if (!isBusy(e)) throw e;
    }
  }
}

/** Test hook: marks the lock as held, then waits up to 30 s for a `release` file. */
function holdWriteLock(dir: string): void {
  writeFileSync(join(dir, "held"), "");
  const stop = Date.now() + 30_000;
  while (!existsSync(join(dir, "release")) && Date.now() < stop) Bun.sleepSync(10);
}

const WAL_RETRY_MS = 10;
const WAL_ATTEMPTS = 500;

function isBusy(e: unknown): boolean {
  return e instanceof Error && "code" in e && e.code === "SQLITE_BUSY";
}

/**
 * Switches the file to WAL. SQLite takes the exclusive lock for this switch without
 * calling the busy handler, so a peer that is still reading in rollback mode makes it
 * fail at once; it is retried for up to about the busy timeout (5 s).
 */
function enableWal(db: Database): void {
  for (let attempt = 1; ; attempt++) {
    try {
      db.run("PRAGMA journal_mode = WAL");
      return;
    } catch (e) {
      if (!isBusy(e) || attempt >= WAL_ATTEMPTS) throw e;
      Bun.sleepSync(WAL_RETRY_MS);
    }
  }
}

/** The durability settings every open of the store applies. */
type Durability = { journal_mode: string; synchronous: number; busy_timeout: number };

/**
 * Sets WAL, `synchronous=FULL` and the busy timeout, then reads each back. A setting that did
 * not take throws, and the open returns it as an error: a store that is not crash-safe must not run. `override` is a test seam
 * that sets another value for a setting, to prove that a failed setting is refused.
 */
function applyDurability(
  db: Database,
  busyMs: number,
  override: Partial<Record<keyof Durability, string>> = {},
): Durability {
  enableWal(db);
  db.run(`PRAGMA synchronous = ${override.synchronous ?? "FULL"}`);
  if (override.busy_timeout !== undefined) db.run(`PRAGMA busy_timeout = ${override.busy_timeout}`);
  if (override.journal_mode !== undefined) db.run(`PRAGMA journal_mode = ${override.journal_mode}`);
  const got = readDurability(db);
  const bad: string[] = [];
  // A store with no file (`:memory:`) cannot be in WAL; SQLite keeps it in `memory`.
  const mode = db.filename === ":memory:" ? "memory" : "wal";
  if (got.journal_mode !== mode) bad.push(`journal_mode is ${got.journal_mode}, not ${mode}`);
  if (got.synchronous !== 2) bad.push(`synchronous is ${got.synchronous}, not 2 (FULL)`);
  if (got.busy_timeout !== busyMs) bad.push(`busy_timeout is ${got.busy_timeout}, not ${busyMs}`);
  if (bad.length > 0) throw new Error(`the store settings did not take: ${bad.join("; ")}`);
  return got;
}

/**
 * The writes of an open: the migration at `migrateAt` (null: none). Under the floor the open
 * writes nothing: a store that must be created, migrated or switched to WAL is refused, and a
 * current WAL store opens for reads.
 */
function prepareOpen(
  path: string,
  db: Database,
  peeked: number | null,
  freeBytes: ((path: string) => number | null) | undefined,
  migrateAt: number | null,
  ctx: MigrationCtx,
): Result<void, StoreError> {
  const free = (freeBytes ?? fsFreeBytes)(path);
  if (free !== null && free < DISK_FLOOR_BYTES) {
    const mode = String(Object.values(db.query("PRAGMA journal_mode").get() ?? {})[0]);
    if (peeked !== LATEST_SCHEMA_VERSION || mode.toLowerCase() !== "wal") {
      return err({ kind: "open-failed", detail: new DiskFloorError(path, free).message });
    }
    return ok(undefined);
  }
  return migrateAt === null ? ok(undefined) : migrate(db, migrateAt, ctx);
}

function readDurability(db: Database): Durability {
  const one = (pragma: string): unknown =>
    Object.values(db.query(`PRAGMA ${pragma}`).get() ?? {})[0];
  return {
    journal_mode: String(one("journal_mode")).toLowerCase(),
    synchronous: Number(one("synchronous")),
    busy_timeout: Number(one("busy_timeout")),
  };
}

function isCantOpen(e: unknown): boolean {
  return e instanceof Error && "code" in e && e.code === "SQLITE_CANTOPEN";
}

type OpenReader = (path: string) => Database;
const openReadOnly: OpenReader = (path) => new Database(path, { readonly: true });

/**
 * Reads the schema version through a read-only connection, which never writes the file.
 * A failure carries `cantOpen` when SQLite said SQLITE_CANTOPEN.
 */
function readOnlyVersion(
  path: string,
  openReader: OpenReader,
): Result<number, StoreError & { cantOpen: boolean }> {
  let db: Database;
  try {
    db = openReader(path);
  } catch (e) {
    return err({ kind: "open-failed", detail: errorText(e), cantOpen: isCantOpen(e) });
  }
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return ok(readVersion(db));
  } catch (e) {
    return err({ kind: "open-failed", detail: errorText(e), cantOpen: isCantOpen(e) });
  } finally {
    db.close();
  }
}

/**
 * Reads PRAGMA user_version through a connection that may write, for a file with no -wal:
 * the main file then holds every commit, and a connection that only reads it leaves the
 * file as it was. Null when SQLite cannot open the file or it is not a database.
 *
 * The file is never opened outside SQLite. POSIX record locks belong to the process, so
 * closing any descriptor of the file drops every lock that this process's SQLite
 * connections hold on it; a peer that closes next then takes the exclusive lock, thinks it
 * is the last user, and deletes the -wal and -shm under a live writer. SQLite keeps a
 * descriptor open until no connection of the process holds a lock, so its own close is safe.
 */
export function sqliteVersion(path: string): number | null {
  let db: Database;
  try {
    db = new Database(path, { readwrite: true, create: false });
  } catch {
    return null;
  }
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return readVersion(db);
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Reads PRAGMA user_version in SQLite's immutable mode, which takes no lock and creates no
 * -shm file, so it works in a read-only directory. Only correct for a file with no -wal,
 * where the main file holds every commit. Null when SQLite cannot open the file.
 */
function immutableVersion(path: string): number | null {
  let db: Database;
  try {
    const uri = `file:${encodeURI(path).replace(/[?#]/g, encodeURIComponent)}?immutable=1`;
    db = new Database(
      uri,
      bunSqlite.constants.SQLITE_OPEN_READONLY | bunSqlite.constants.SQLITE_OPEN_URI,
    );
  } catch {
    return null;
  }
  try {
    return readVersion(db);
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * The schema version of an existing file, read without a writable connection. A WAL
 * database closed cleanly has no -wal or -shm file, and some systems (macOS; any
 * system when the directory is read-only) refuse to open it read-only. With no -wal
 * file the main file holds every commit, so its header has the current version.
 */
function peekVersion(path: string, openReader: OpenReader): Result<number, StoreError> {
  for (let attempt = 1; ; attempt++) {
    const viaSqlite = readOnlyVersion(path, openReader);
    if (viaSqlite.ok) return viaSqlite;
    if (!existsSync(`${path}-wal`)) {
      const version = sqliteVersion(path) ?? immutableVersion(path);
      return version === null ? viaSqlite : ok(version);
    }
    // A peer that is creating the database, or switching it to WAL, can make the
    // read-only open fail with SQLITE_CANTOPEN for a moment: the -wal file exists but
    // the -shm file does not yet. It is retried within the same budget as SQLITE_BUSY,
    // unless the file is unreadable, which is permanent.
    if (!viaSqlite.error.cantOpen || !isReadable(path) || attempt >= WAL_ATTEMPTS) {
      return viaSqlite;
    }
    Bun.sleepSync(WAL_RETRY_MS);
  }
}

function isReadable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Closes a writable connection that must leave the file as it found it. The last
 * connection to close a WAL database checkpoints the WAL into the main file, so a
 * read-only connection first joins the database in a read transaction and stays open
 * until the writable one is closed: the writable close is then never the last one,
 * and a read-only connection never checkpoints. Errors here are ignored; the caller
 * is already returning a failure.
 */
function closeBehindReader(path: string, db: Database): void {
  let reader: Database | null = null;
  try {
    reader = new Database(path, { readonly: true });
    reader.run("PRAGMA busy_timeout = 5000");
    reader.run("BEGIN");
    readVersion(reader);
  } catch {
    // Without a reader the close below may checkpoint; nothing better is possible.
  }
  try {
    db.close();
  } finally {
    if (reader !== null) {
      if (reader.inTransaction) reader.run("COMMIT");
      reader.close();
    }
  }
}

/**
 * Test seam: lets a test change the file between the read-only version check and the
 * writable open, the window another process could write in. Production passes none.
 */
export type StoreOpenHooks = {
  readonly beforeWritableOpen?: () => void;
  /** Replaces the read-only open used for the version check. */
  readonly openReader?: (path: string) => Database;
  /**
   * Tables HQ owns: this connection aborts every insert, update and delete on them. Pass
   * `HQ_OWNED` on a worker. Absent, nothing is guarded.
   */
  readonly hqOwned?: readonly string[];
  /** How long a writer waits for a peer's write lock, in ms. Default 5000; a test sets 0. */
  readonly busyTimeoutMs?: number;
  /** The namespaces of the config, for the card key migration (D7). Absent: no evidence. */
  readonly cardKeyWorld?: CardKeyWorld | undefined;
  /** `operator.enabled`: the operator split is on. Default off. */
  readonly operatorOn?: boolean | undefined;
  /** The addresses `em` reads as its own (`standInAddresses`). Default: none. */
  readonly standIn?: readonly string[] | undefined;
  /** The `owns` of each project, by connection: what the readers hold in scope. Default: none. */
  readonly scope?: ReadonlyMap<string, readonly Owns[]> | undefined;
  /** Where the open line goes. Default: `devd.log` beside the store file. */
  readonly logger?: Logger;
  /**
   * Test seam: runs between the choice of a new row id and the insert, on the connection of the
   * write. A test raises `max(id)` of the table here, so the chosen id is stale.
   */
  readonly afterIdChoice?: (table: string, db: Database) => void;
  /** Test seam: runs in `setSessionLive` between the read of the row and the write. */
  readonly afterSessionRead?: (sessionId: string) => void;
  /** Test seam: the free bytes of the file system of the store file. Default `statfs`. */
  readonly freeBytes?: (path: string) => number | null;
  /** Test seam: sets this value for a durability setting, so the open must refuse it. */
  readonly settingOverride?: Partial<
    Record<"journal_mode" | "synchronous" | "busy_timeout", string>
  >;
};

/**
 * The tables only HQ writes; a worker reaches them through `devd hq-store`. Later cards
 * add names here.
 */
export const HQ_OWNED: readonly string[] = [
  "lead_policy_snapshots",
  "ship_landings",
  "pmv_verdicts",
  "pmv_waits",
  "review_verdicts",
  "review_budgets",
  "spec_evidence_attempts",
  "outcomes",
  "finding_waivers",
  "finding_replies",
  "base_red",
];

/**
 * TEMP triggers that abort a write to each listed table. A TEMP trigger lives in this
 * connection only: HQ's own connections and the file are untouched.
 */
export function guardHqOwned(db: Database, tables: readonly string[]): void {
  for (const table of tables) {
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error(`not a table name: ${table}`);
    const known = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $name")
      .get({ name: table });
    if (known === null) throw new Error(`no table named ${table}`);
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.run(
        `CREATE TEMP TRIGGER hq_owned_${table}_${op.toLowerCase()} BEFORE ${op} ON main.${table}
         BEGIN SELECT RAISE(ABORT, 'table ${table} is owned by HQ; use devd hq-store'); END`,
      );
    }
  }
}

/** Why devd resumed a session without being asked. */
export type AutoResumeCause = "message" | "crash" | "cap" | "rebase" | "dependency" | "owner-need";

/** One run of a project's staging command at a commit. */
export type DeployRun = {
  readonly project: string;
  readonly commit: string;
  readonly attempt: number;
};

/** The most attempts of the live TL exit matrix that one version gets. */
const MATRIX_MAX_ATTEMPTS = 2;

/** A `matrix.run` passed only with exit 0, no failed test and at least one passed test. */
const matrixPassed = (d: Record<string, unknown>): boolean =>
  d.exit === 0 && d.failed === 0 && typeof d.passed === "number" && d.passed > 0;

/** The event kinds that fill the log fastest; the prune deletes only these. */
export const PRUNED_EVENT_KINDS: readonly string[] = [
  "tick.run",
  "tick.flag",
  "machine.disk-read",
  "card.restore-checked",
  "tick.deferral",
  "session.idle",
];
/** A row of a pruned kind older than this is deleted. */
export const EVENT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/** The most rows one prune deletes, so the prune never slows a pass. */
export const PRUNE_BATCH = 5000;

/** The query of `cardsWithOpenAsk`: it starts from the open asks, never from the whole history. */
const CARDS_WITH_OPEN_ASK_SQL = `SELECT a.id, a.card_id FROM messages a INDEXED BY messages_open_asks
  WHERE a.type = 'ask' AND a.closed_at IS NULL AND a.card_id IS NOT NULL
    AND (a.to_addr IN ('owner', 'em')
         OR a.to_addr IN (SELECT session_id FROM sessions WHERE role = 'em'))
  ORDER BY a.id`;

const QUERIES = new Map<string, number>();

/** The store queries made in this process, by method; a lookup answered from a pass read is no query. */
export function storeQueryCounts(): ReadonlyMap<string, number> {
  return QUERIES;
}

/**
 * The key of one answer that `keptUntilWrite` keeps. It holds the kept answer of each pass, with
 * the write counters it was made at, so the answer keeps its own type.
 */
export class KeptKey<T> {
  readonly name: string;
  /** @internal */
  readonly slots = new WeakMap<object, { changes: number; version: number; value: T }>();
  constructor(name: string) {
    this.name = name;
  }
}

const KEPT_READS = new Map<string, { calls: number; runs: number }>();

/** For each key of `keptUntilWrite`: the calls and the runs of its function in this process. */
export function keptReadCounts(): ReadonlyMap<string, { calls: number; runs: number }> {
  return KEPT_READS;
}

/**
 * Counts one store query of `method`, and again as `method:<how>`: `whole` reads a whole table,
 * `guarded` is a direct read inside a transaction, `live` a direct read outside one.
 */
function countStoreQuery(method: string, how?: "whole" | "guarded" | "live"): void {
  QUERIES.set(method, (QUERIES.get(method) ?? 0) + 1);
  if (how !== undefined)
    QUERIES.set(`${method}:${how}`, (QUERIES.get(`${method}:${how}`) ?? 0) + 1);
}

/**
 * A whole-table answer with the `data_version` it was read at and the fingerprint of its table at
 * that read. A changed `data_version` means some table changed; equal fingerprints mean this one
 * did not.
 */
type Kept<T> = { version: number; fingerprint: string; rows: T[] };

/** The answers a tick pass remembers; see `Store.beginPassReads`. */
class PassReads {
  readonly cards = new Map<string, boolean>();
  readonly kinds = new Map<string, { kinds: readonly string[]; rows: EventRow[] }>();
  /** Every session by id; null until the first read. */
  sessions: Map<string, SessionRow> | null = null;
  /** True after a write that may have changed `sessions`: the touched rows are read again. */
  sessionsStale = false;
  /** The last touched row of `sessions` that the remembered rows hold. */
  sessionsMark = 0;
  /** Every blocker by id; null until the first read. */
  blockers: Map<number, BlockerRow> | null = null;
  /** The blockers oldest first; null when a write changed them since. */
  blockersSorted: BlockerRow[] | null = null;
  blockersStale = false;
  blockersMark = 0;
  /** The whole-table answers below, each with the `data_version` of the read; null after a write that could change it. */
  needStates: Kept<NeedBlockerState> | null = null;
  sessionList: Kept<SessionRow> | null = null;
  ended: Kept<{ card: string; at: number }> | null = null;

  /** Drops the answers that an event of `kind` could change. */
  noteWrite(kind: string): void {
    if (kind === "card.done" || kind === "card.landed" || kind === "card.moved") this.cards.clear();
    if (kind === "card.done" || kind === "card.moved") this.ended = null;
    for (const [key, kept] of this.kinds) if (kept.kinds.includes(kind)) this.kinds.delete(key);
  }

  /** Drops what a write statement could change. */
  noteSql(sql: string): void {
    if (READ_SQL.test(sql)) return;
    if (/\bsessions\b/i.test(sql)) {
      this.sessionsStale = true;
      this.sessionList = null;
    }
    if (/\bblockers\b/i.test(sql)) {
      this.blockersStale = true;
      this.needStates = null;
    }
    if (/\bdelete\s+from\s+events\b/i.test(sql)) this.clear();
  }

  clear(): void {
    this.cards.clear();
    this.kinds.clear();
    this.sessions = null;
    this.blockers = null;
    this.blockersSorted = null;
    this.needStates = null;
    this.sessionList = null;
    this.ended = null;
  }
}

/** The state and holder of one need blocker, as `needBlockerStates` returns it. */
type NeedBlockerState = {
  readonly cause: string;
  readonly state: BlockerState;
  readonly owner: string;
};

const NEED_STATES = {
  get: (m: PassReads) => m.needStates,
  set: (m: PassReads, k: Kept<NeedBlockerState>) => {
    m.needStates = k;
  },
};
const SESSION_LIST = {
  get: (m: PassReads) => m.sessionList,
  set: (m: PassReads, k: Kept<SessionRow>) => {
    m.sessionList = k;
  },
};
const ENDED_CARDS = {
  get: (m: PassReads) => m.ended,
  set: (m: PassReads, k: Kept<{ card: string; at: number }>) => {
    m.ended = k;
  },
};

/** A message that repeats an earlier one inside this window is not queued again. */
const REPEAT_MESSAGE_WINDOW_MS = 10 * 60 * 1000;

/** The `path` fields of a `session.exit` event: the stop's own, or `ended` for a unit that ended by itself. */
function exitPathData(
  reason: ExitReason | null,
  took: { readonly path: string; readonly survivors?: number | undefined } | undefined,
): Record<string, string | number> {
  if (took === undefined) return reason === null || reason === "ended" ? { path: "ended" } : {};
  return took.survivors === undefined
    ? { path: took.path }
    : { path: took.path, survivors: took.survivors };
}

export class Store {
  #passReads: PassReads | null = null;
  readonly #db: Database;
  /** The connection without the write guard: the bookkeeping of the pass reads uses it. */
  readonly #raw: Database;
  readonly #clock: Clock;
  readonly #busyMs: number;
  /** True while `atomicallyNow` runs its outermost transaction. */
  #immediate = false;
  /** True when `operator.enabled` is on: the routing rule sends machine traffic to ops. */
  operatorOn = false;
  /** The addresses `em` reads as its own, from the config the store was opened with. */
  #standIn: readonly string[] = [];

  readonly #free: () => number | null;
  readonly #afterIdChoice: ((table: string, db: Database) => void) | undefined;
  readonly #afterSessionRead: ((sessionId: string) => void) | undefined;

  /**
   * Chooses the id of the next row of `table`, above both `max(id)` and the AUTOINCREMENT
   * counter, and checks it again just before the insert: a row that a stale view hid raises
   * `max(id)`, and the write is refused with `StaleIdError`. Runs in the write transaction.
   */
  #claimId(table: GuardedTable): number {
    // `events` and `messages` are AUTOINCREMENT: their counter in `sqlite_sequence` is the highest
    // id ever stored, never below `max(id)`, and reading it is one lookup. `pmv_verdicts` has no
    // counter, so its highest rowid is read.
    const highest = (): number => {
      if (table === "pmv_verdicts")
        return z
          .strictObject({ m: z.number().int() })
          .parse(this.#db.query("SELECT COALESCE(MAX(rowid), 0) AS m FROM pmv_verdicts").get()).m;
      const row = this.#db
        .query("SELECT seq FROM sqlite_sequence WHERE name = $table")
        .get({ table });
      return row === null ? 0 : z.strictObject({ seq: z.number().int() }).parse(row).seq;
    };
    const id = highest() + 1;
    this.#afterIdChoice?.(table, this.#db);
    const now = highest();
    if (now >= id) throw new StaleIdError(table, id, now);
    return id;
  }

  /** Runs `insert` with a guarded new id, inside one write transaction. */
  #withId<T>(table: GuardedTable, insert: (id: number) => T): T {
    const run = (): T => insert(this.#claimId(table));
    return this.#db.inTransaction ? run() : this.#db.transaction(run).immediate();
  }

  /** Throws `DiskFloorError` when a write must not run. */
  #refuseWrite(): void {
    const free = this.#free();
    if (free !== null && free < DISK_FLOOR_BYTES) throw new DiskFloorError(this.path, free);
  }

  /** True when free space on the file system of the store file is under the floor. */
  belowDiskFloor(): boolean {
    const free = this.#free();
    return free !== null && free < DISK_FLOOR_BYTES;
  }

  /** The file of this store; `:memory:` for a store made by the tests that have no file. */
  readonly path: string;

  private constructor(
    db: Database,
    clock: Clock,
    busyMs: number,
    operatorOn?: boolean,
    path = ":memory:",
    freeBytes: (path: string) => number | null = fsFreeBytes,
    afterIdChoice?: (table: string, db: Database) => void,
    afterSessionRead?: (sessionId: string) => void,
    scope?: ReadonlyMap<string, readonly Owns[]>,
  ) {
    this.path = path;
    this.#scope = scope ?? new Map();
    this.#afterSessionRead = afterSessionRead;
    this.#afterIdChoice = afterIdChoice;
    this.#free = () => (path === ":memory:" ? null : freeBytes(path));
    this.#db = guardWrites(
      db,
      () => this.#refuseWrite(),
      (sql) => this.#passReads?.noteSql(sql),
    );
    this.operatorOn = operatorOn === true;
    this.#clock = clock;
    this.#busyMs = busyMs;
    // Counts the writes of this connection to `sessions` in the temp schema, so no migration
    // is needed. `changeStamp` adds the version that another connection's write changes.
    db.run("CREATE TEMP TABLE IF NOT EXISTS sessions_writes (n INTEGER NOT NULL)");
    db.run(
      "INSERT INTO temp.sessions_writes SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM temp.sessions_writes)",
    );
    for (const op of ["INSERT", "UPDATE", "DELETE"])
      db.run(
        `CREATE TEMP TRIGGER IF NOT EXISTS sessions_writes_${op.toLowerCase()} AFTER ${op} ON main.sessions
         BEGIN UPDATE sessions_writes SET n = n + 1; END`,
      );
    // While a pass remembers its reads, the rows of `sessions` and `blockers` that a write of this
    // connection touched are listed, so the remembered rows are updated and not read all again.
    db.run("CREATE TEMP TABLE IF NOT EXISTS pass_reads_on (on_ INTEGER NOT NULL)");
    db.run(
      "INSERT INTO temp.pass_reads_on SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM temp.pass_reads_on)",
    );
    const touching: [string, string, string][] = [
      ["sessions", "session_id", "TEXT"],
      ["blockers", "id", "INTEGER"],
    ];
    const ops: [string, string][] = [
      ["INSERT", "NEW"],
      ["UPDATE", "NEW"],
      ["DELETE", "OLD"],
    ];
    for (const [table, key, type] of touching) {
      db.run(`CREATE TEMP TABLE IF NOT EXISTS pass_touched_${table} (id ${type} NOT NULL)`);
      for (const [op, row] of ops)
        db.run(
          `CREATE TEMP TRIGGER IF NOT EXISTS pass_touched_${table}_${op.toLowerCase()} AFTER ${op} ON main.${table}
           WHEN (SELECT on_ FROM temp.pass_reads_on) = 1
           BEGIN INSERT INTO pass_touched_${table} VALUES (${row}.${key}); END`,
        );
    }
    this.#raw = db;
  }

  /**
   * Opens (or creates) the store and applies pending migrations. A database whose
   * schema is newer than this binary is refused before anything is written to it.
   */
  static open(path: string, clock: Clock, hooks: StoreOpenHooks = {}): Result<Store, StoreError> {
    // An existing file is checked read-only first: closing a writable connection can
    // checkpoint the WAL into the file, so a newer schema never gets a writable one.
    let peeked: number | null = null;
    if (existsSync(path)) {
      const found = peekVersion(path, hooks.openReader ?? openReadOnly);
      if (!found.ok) return found;
      peeked = found.value;
      if (found.value > LATEST_SCHEMA_VERSION) {
        return err({
          kind: "schema-too-new",
          found: found.value,
          supported: LATEST_SCHEMA_VERSION,
        });
      }
    }
    hooks.beforeWritableOpen?.();
    // Test hook: with DEVD_TEST_BUSY_MS set, a peer that holds the write lock must not
    // block the open, so a current schema is not migrated.
    const testBusy = process.env.DEVD_TEST_BUSY_MS;
    const testBusyMs = testBusy === undefined || testBusy === "" ? null : Number(testBusy);
    const current = testBusyMs !== null && peeked === LATEST_SCHEMA_VERSION;
    let db: Database;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // The file may hold owner prompt text: create it for the owner alone, and close an
      // older file that was readable by others.
      closeToOthers(path);
      db = new Database(path, { create: true, strict: true });
    } catch (e) {
      return err({ kind: "open-failed", detail: errorText(e) });
    }
    try {
      // Wait for a peer that holds the write lock instead of failing at once.
      const busyMs = testBusyMs ?? hooks.busyTimeoutMs ?? 5000;
      db.run(`PRAGMA busy_timeout = ${busyMs}`);
      const migrated = prepareOpen(
        path,
        db,
        peeked,
        hooks.freeBytes,
        current ? null : clock.now(),
        migrationCtx(hooks),
      );
      if (!migrated.ok) {
        closeBehindReader(path, db);
        return migrated;
      }
      // Only after the version check: switching to WAL rewrites the file header.
      applyDurability(db, busyMs, hooks.settingOverride);
      guardHqOwned(db, hooks.hqOwned ?? []);
      // A first read makes the WAL index, so the log line can name it.
      readVersion(db);
      logStoreOpen(path, "write", ["create", "strict", "readwrite"], clock, hooks.logger);
      const store = new Store(
        db,
        clock,
        busyMs,
        hooks.operatorOn,
        path,
        hooks.freeBytes,
        hooks.afterIdChoice,
        hooks.afterSessionRead,
        hooks.scope,
      );
      return ok(store);
    } catch (e) {
      closeBehindReader(path, db);
      return err({ kind: "open-failed", detail: errorText(e) });
    }
  }

  /**
   * The one way for devd's own code to open a store: `config` (what loaded from the config file,
   * or undefined when it could not be read) gives the operator split, so no opener can send a
   * message and miss the routing. A guard test bans `Store.open` in src.
   */
  static openAt(
    path: string,
    config: StoreConfig | undefined,
    clock: Clock,
    hooks: StoreOpenHooks = {},
  ): Result<Store, StoreError> {
    const opened = Store.open(path, clock, {
      operatorOn: config?.operator?.enabled === true,
      cardKeyWorld: bareIdCompat() ? undefined : worldOf(config),
      scope: scopeRulesOf(config),
      ...hooks,
    });
    if (opened.ok) {
      opened.value.#standIn =
        hooks.standIn ?? (config === undefined ? [] : standInAddresses(config));
      opened.value.#idKeys = idKeysOf(config);
      opened.value.#namespaces = namespacesOfConnections(config);
    }
    return opened;
  }

  /** `openAt` for the store of the config: its `db_path`, else `devd.db` in `home`. */
  static openIn(
    home: string,
    config: StoreConfig | undefined,
    clock: Clock,
    hooks: StoreOpenHooks = {},
  ): Result<Store, StoreError> {
    return Store.openAt(config?.db_path ?? join(home, "devd.db"), config, clock, hooks);
  }

  /**
   * Opens an existing store through a read-only connection. It never creates, migrates, indexes
   * or chmods the file: a file that does not exist, or is not at this binary's schema, is
   * refused. A caller that is not yet proven uses it, so it cannot change the store.
   * With `anySchema` a store at a newer schema is read too (an older one is still refused): a
   * read-only check on a machine that runs an older build than the store.
   */
  static openReadOnly(
    path: string,
    clock: Clock,
    opts: { readonly anySchema?: boolean; readonly logger?: Logger } = {},
  ): Result<Store, StoreError> {
    if (!existsSync(path)) return err({ kind: "open-failed", detail: "no store at this path" });
    const found = peekVersion(path, openReadOnly);
    if (!found.ok) return found;
    const newer = found.value > LATEST_SCHEMA_VERSION;
    if (newer && opts.anySchema !== true)
      return err({
        kind: "schema-too-new",
        found: found.value,
        supported: LATEST_SCHEMA_VERSION,
      });
    if (found.value !== LATEST_SCHEMA_VERSION && !newer)
      return err({
        kind: "open-failed",
        detail: `the store is at schema ${found.value}, not ${LATEST_SCHEMA_VERSION}`,
      });
    try {
      const db = openReadOnly(path);
      db.run("PRAGMA busy_timeout = 5000");
      logStoreOpen(path, "read-only", ["readonly"], clock, opts.logger);
      return ok(new Store(db, clock, 5000));
    } catch (e) {
      return err({ kind: "open-failed", detail: errorText(e) });
    }
  }

  schemaVersion(): number {
    return readVersion(this.#db);
  }

  /** The durability settings of this connection, as the log line states them. */
  durabilityLine(): string {
    const d = readDurability(this.#db);
    return `journal_mode=${d.journal_mode} synchronous=${d.synchronous} busy_timeout=${d.busy_timeout}`;
  }

  /**
   * How a symptom query runs: the default is a child process on a read-only connection, killed at
   * the limit. A unit test replaces it, since the unit tier may start no process.
   */
  symptomExec: SymptomExec = spawnSymptom;

  /**
   * Runs one symptom query on a read-only connection of this store, in a child process that is
   * killed at `limitMs`. `$now` is bound to `now`. The answer is the one whole number the query
   * returns, or why it is none.
   */
  async symptomRun(
    query: string,
    now: number,
    limitMs: number,
  ): Promise<
    { readonly ok: true; readonly value: number } | { readonly ok: false; readonly why: string }
  > {
    if (this.path === ":memory:") return { ok: false, why: "the store has no file to read" };
    const done = await this.symptomExec(this.path, query, now, limitMs);
    const { out, errText, code } = done;
    if (done.killed) return { ok: false, why: `the query ran past ${limitMs} ms` };
    if (code !== 0) {
      const line =
        errText
          .trim()
          .split("\n")
          .find((l) => /error/i.test(l)) ?? "the query failed";
      return { ok: false, why: `the query failed: ${line.slice(0, 200)}` };
    }
    const parsed = z.array(z.array(z.unknown())).safeParse(JSON.parse(out));
    const only = parsed.success && parsed.data.length === 1 ? parsed.data[0] : undefined;
    if (!parsed.success || parsed.data.length !== 1)
      return {
        ok: false,
        why: `the query returned ${parsed.success ? parsed.data.length : "no"} rows, not one`,
      };
    const cell = only?.length === 1 ? only[0] : undefined;
    return typeof cell === "number" && Number.isInteger(cell)
      ? { ok: true, value: cell }
      : { ok: false, why: "the query did not return one whole number" };
  }

  /** `PRAGMA quick_check` of the store: the rows it reports, `["ok"]` for a sound file. */
  quickCheck(): string[] {
    return this.#db
      .query<{ quick_check: string }, []>("PRAGMA quick_check")
      .all()
      .map((r) => r.quick_check);
  }

  /**
   * Writes a consistent copy of the live store to `file` with `VACUUM INTO`: it reads one
   * snapshot while writers go on. The file must not exist. The online backup API is not used: it
   * is not bound in Bun, and a second SQLite library in this process, once closed, releases the
   * file locks of this connection (POSIX locks belong to the process), which breaks later writes.
   */
  backupTo(file: string): void {
    this.#db.run("VACUUM INTO ?", [file]);
  }

  /** The time of the clock this store was opened with. */
  now(): number {
    return this.#clock.now();
  }

  close(): void {
    this.#db.close();
  }

  /** Stores a repo recipe, or replaces the recipe of the same name; its status is `missing`. */
  addNeed(repo: string, name: string, install: string, check: string): void {
    const r = NeedRow.parse({
      repo,
      name,
      install,
      check_cmd: check,
      status: "missing",
      updated_at: this.#clock.now(),
    });
    this.#db
      .query(
        `INSERT OR REPLACE INTO needs (repo, name, install, check_cmd, status, updated_at)
         VALUES ($repo, $name, $install, $check_cmd, $status, $updated_at)`,
      )
      .run(r);
  }

  /** The repo's recipes, by name. */
  listNeeds(repo: string): NeedRow[] {
    const rows = this.#db
      .query(
        `SELECT ${REPO_NEED_COLUMNS} FROM needs WHERE repo = $repo AND level = 'repo' ORDER BY name`,
      )
      .all({ repo });
    return z.array(NeedRow).parse(rows);
  }

  /** Every stored recipe with its last status. A read only: it runs no check and no install. */
  allNeeds(): NeedRow[] {
    return z
      .array(NeedRow)
      .parse(
        this.#db
          .query(`SELECT ${REPO_NEED_COLUMNS} FROM needs WHERE level = 'repo' ORDER BY repo, name`)
          .all(),
      );
  }

  /** Stores a machine-level need, or replaces the one of the same name. */
  addMachineNeed(
    name: string,
    install: string,
    check: string,
    machines: string,
    sudo: boolean,
  ): void {
    const r = MachineNeedRow.parse({
      name,
      install,
      check_cmd: check,
      machines,
      sudo: sudo ? 1 : 0,
      updated_at: this.#clock.now(),
    });
    this.#db
      .query(
        `INSERT OR REPLACE INTO needs
           (repo, name, install, check_cmd, status, updated_at, level, machines, sudo)
         VALUES ('', $name, $install, $check_cmd, 'missing', $updated_at, 'machine', $machines, $sudo)`,
      )
      .run({ ...r, sudo: r.sudo ? 1 : 0 });
    // A new recipe voids the earlier results: no machine has been checked against it.
    this.#db.query("DELETE FROM machine_checks WHERE name = $name").run({ name });
  }

  /** The machine-level needs, by name. */
  listMachineNeeds(): MachineNeedRow[] {
    const rows = this.#db
      .query(
        `SELECT name, install, check_cmd, machines, sudo, updated_at FROM needs
         WHERE level = 'machine' ORDER BY name`,
      )
      .all();
    return z.array(MachineNeedRow).parse(rows);
  }

  /** Removes a machine-level need; false when there is none of that name. */
  deleteMachineNeed(name: string): boolean {
    return (
      this.#db.query("DELETE FROM needs WHERE level = 'machine' AND name = $name").run({ name })
        .changes > 0
    );
  }

  /** Stores what a machine's check of a machine need found. */
  recordMachineCheck(machine: string, name: string, has: boolean): void {
    const r = MachineCheckRow.parse({
      machine,
      name,
      has: has ? 1 : 0,
      checked_at: this.#clock.now(),
    });
    this.#db
      .query(
        `INSERT OR REPLACE INTO machine_checks (machine, name, has, checked_at)
         VALUES ($machine, $name, $has, $checked_at)`,
      )
      .run({ ...r, has: r.has ? 1 : 0 });
  }

  /** The stored check results of every machine. A machine with no row has not been checked. */
  machineChecks(): MachineCheckRow[] {
    const rows = this.#db
      .query("SELECT machine, name, has, checked_at FROM machine_checks ORDER BY machine, name")
      .all();
    return z.array(MachineCheckRow).parse(rows);
  }

  /** Sets the status of a recipe; false when the recipe does not exist. */
  setNeedStatus(repo: string, name: string, status: NeedRow["status"]): boolean {
    const res = this.#db
      .query(
        "UPDATE needs SET status = $status, updated_at = $at WHERE repo = $repo AND name = $name",
      )
      .run({ repo, name, status, at: this.#clock.now() });
    return res.changes > 0;
  }

  /** Inserts a card row, or replaces the row with the same card id. */
  upsertCard(row: CardRow): void {
    const r = CardRow.parse(row);
    this.#db
      .query(
        `INSERT OR REPLACE INTO cards (card_id, repo, card_class, spawn_time, merge_time, wall_time_ms,
          input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens)
         VALUES ($card_id, $repo, $card_class, $spawn_time, $merge_time, $wall_time_ms,
          $input_tokens, $cache_read_tokens, $cache_creation_tokens, $output_tokens)`,
      )
      .run(r);
  }

  listCards(): CardRow[] {
    const rows = this.#db.query("SELECT * FROM cards ORDER BY card_id").all();
    return z.array(CardRow).parse(rows);
  }

  /** Inserts a tracker card, or replaces the row with the same connection and Linear id. */
  upsertTrackerCard(row: TrackerCardRow): void {
    const r = TrackerCardRow.parse(row);
    this.#db
      .query(
        `INSERT OR REPLACE INTO tracker_cards (connection, linear_id, title, state_id, state_name,
          url, refreshed_at, item)
         VALUES ($connection, $linear_id, $title, $state_id, $state_name, $url, $refreshed_at, $item)`,
      )
      .run({ ...r, item: r.item ?? null });
  }

  /** The cursor and the last audit of the tick's card cache of a connection. */
  tickCardSync(connection: string): {
    cursor: number | null;
    audit_at: number | null;
    closed_key: string | null;
  } {
    const row = this.#db
      .query(
        "SELECT cursor, audit_at, closed_key FROM tick_card_sync WHERE connection = $connection",
      )
      .get({ connection });
    return (
      z
        .strictObject({
          cursor: z.number().int().nullable(),
          audit_at: z.number().int().nullable(),
          closed_key: z.string().nullable(),
        })
        .nullable()
        .parse(row) ?? { cursor: null, audit_at: null, closed_key: null }
    );
  }

  /** The closed cards of a connection as stored (JSON text each), with the key they were built for. */
  tickClosedCards(connection: string): string[] {
    const rows = this.#db
      .query("SELECT card FROM tick_closed_cards WHERE connection = $connection ORDER BY card_id")
      .all({ connection });
    return z
      .array(z.strictObject({ card: z.string() }))
      .parse(rows)
      .map((r) => r.card);
  }

  /**
   * Updates the closed list of a connection in one step: `put` are stored, `drop` are removed. With
   * `replace` the list is first emptied. `key` is the closed-state key that the list now holds;
   * `cursor` moves the change cursor in the same step, so list and cursor never disagree.
   */
  updateTickClosed(
    connection: string,
    change: {
      readonly put: readonly { id: string; card: string }[];
      readonly drop: readonly string[];
      readonly replace: boolean;
      readonly key: string | null;
      readonly cursor?: number;
    },
  ): void {
    this.atomically(() => {
      if (change.replace)
        this.#db
          .query("DELETE FROM tick_closed_cards WHERE connection = $connection")
          .run({ connection });
      for (const id of change.drop)
        this.#db
          .query("DELETE FROM tick_closed_cards WHERE connection = $connection AND card_id = $id")
          .run({ connection, id });
      for (const c of change.put)
        this.#db
          .query(
            "INSERT OR REPLACE INTO tick_closed_cards (connection, card_id, card) VALUES ($connection, $id, $card)",
          )
          .run({ connection, id: c.id, card: c.card });
      const old = this.tickCardSync(connection);
      this.#db
        .query(
          `INSERT OR REPLACE INTO tick_card_sync (connection, cursor, audit_at, closed_key)
           VALUES ($connection, $cursor, $audit_at, $key)`,
        )
        .run({
          connection,
          cursor: change.cursor ?? old.cursor,
          audit_at: old.audit_at,
          key: change.key,
        });
    });
  }

  /** Sets the cursor and the audit time of a connection that are given. */
  setTickCardSync(connection: string, set: { cursor?: number; audit_at?: number }): void {
    const old = this.tickCardSync(connection);
    this.#db
      .query(
        `INSERT OR REPLACE INTO tick_card_sync (connection, cursor, audit_at, closed_key)
         VALUES ($connection, $cursor, $audit_at, $closed_key)`,
      )
      .run({
        connection,
        cursor: set.cursor ?? old.cursor,
        audit_at: set.audit_at ?? old.audit_at,
        closed_key: old.closed_key,
      });
  }

  /** The id and tracker update time of every cached card of a connection. */
  tickCachedTimes(connection: string): { card_id: string; updated_at: number }[] {
    const rows = this.#db
      .query("SELECT card_id, updated_at FROM tick_card_cache WHERE connection = $connection")
      .all({ connection });
    return z
      .array(z.strictObject({ card_id: z.string(), updated_at: z.number().int() }))
      .parse(rows);
  }

  /** The cached cards of the given connections, oldest read first, ties by card id; at most `limit`. */
  tickOldestCached(
    connections: readonly string[],
    limit: number,
  ): { connection: string; card_id: string; detail: string }[] {
    if (connections.length === 0) return [];
    const marks = connections.map(() => "?").join(", ");
    const rows = this.#db
      .query(
        `SELECT connection, card_id, detail FROM tick_card_cache WHERE connection IN (${marks})
         ORDER BY read_at, card_id, connection LIMIT ?`,
      )
      .all(...connections, limit);
    return z
      .array(z.strictObject({ connection: z.string(), card_id: z.string(), detail: z.string() }))
      .parse(rows);
  }

  /** The cached card detail (JSON text) of one card, or null. */
  tickCachedCard(connection: string, cardId: string): string | null {
    const row = this.#db
      .query("SELECT detail FROM tick_card_cache WHERE connection = $connection AND card_id = $id")
      .get({ connection, id: cardId });
    return z.strictObject({ detail: z.string() }).nullable().parse(row)?.detail ?? null;
  }

  putTickCachedCard(
    connection: string,
    cardId: string,
    detail: string,
    updatedAt: number,
    readAt: number,
  ): void {
    this.#db
      .query(
        `INSERT OR REPLACE INTO tick_card_cache (connection, card_id, detail, updated_at, read_at)
         VALUES ($connection, $id, $detail, $updated_at, $read_at)`,
      )
      .run({ connection, id: cardId, detail, updated_at: updatedAt, read_at: readAt });
  }

  /** Drops the cached copies of the given cards, or of the whole connection when none are given. */
  dropTickCachedCards(connection: string, cardIds?: readonly string[]): void {
    if (cardIds === undefined) {
      this.#db
        .query("DELETE FROM tick_card_cache WHERE connection = $connection")
        .run({ connection });
      return;
    }
    for (const id of cardIds)
      this.#db
        .query("DELETE FROM tick_card_cache WHERE connection = $connection AND card_id = $id")
        .run({ connection, id });
  }

  /** The pin list of a project: card ids in the order the Engineers pick them. */
  pinnedCards(project: string): string[] {
    const rows = this.#db
      .query("SELECT card_id FROM card_pins WHERE project = $project ORDER BY position")
      .all({ project });
    return z
      .array(z.strictObject({ card_id: z.string() }))
      .parse(rows)
      .map((r) => r.card_id);
  }

  /** Replaces the whole pin list of a project with `ids`; an empty list clears it. */
  replacePins(project: string, ids: readonly string[]): void {
    this.#db
      .transaction(() => {
        this.#db.query("DELETE FROM card_pins WHERE project = $project").run({ project });
        ids.forEach((card_id, position) => {
          this.#db
            .query(
              "INSERT INTO card_pins (project, position, card_id) VALUES ($project, $position, $card_id)",
            )
            .run({ project, position, card_id });
        });
      })
      .immediate();
  }

  /**
   * The milestone names a project works, first is highest. A project whose list was never set
   * gets the old `current_milestone` as its one item, once: the marker row stops a second copy,
   * so a list that was emptied stays empty.
   */
  milestoneSet(project: string, legacy?: string): string[] {
    return this.#db
      .transaction(() => {
        const marked = this.#db
          .query("SELECT 1 AS found FROM milestone_set_imported WHERE project = $project")
          .get({ project });
        if (marked === null) {
          this.#db
            .query("INSERT INTO milestone_set_imported (project) VALUES ($project)")
            .run({ project });
          if (legacy !== undefined && this.#milestoneRows(project).length === 0)
            this.#db
              .query(
                "INSERT INTO milestone_sets (project, position, name) VALUES ($project, 0, $name)",
              )
              .run({ project, name: legacy });
        }
        return this.#milestoneRows(project);
      })
      .immediate();
  }

  #milestoneRows(project: string): string[] {
    const rows = this.#db
      .query("SELECT name FROM milestone_sets WHERE project = $project ORDER BY position")
      .all({ project });
    return z
      .array(z.strictObject({ name: z.string() }))
      .parse(rows)
      .map((r) => r.name);
  }

  /** Replaces the project's milestone list with `names`; the legacy copy is marked done. */
  replaceMilestoneSet(project: string, names: readonly string[]): void {
    this.#db
      .transaction(() => {
        this.#db
          .query("INSERT OR IGNORE INTO milestone_set_imported (project) VALUES ($project)")
          .run({ project });
        this.#db.query("DELETE FROM milestone_sets WHERE project = $project").run({ project });
        names.forEach((name, position) => {
          this.#db
            .query(
              "INSERT INTO milestone_sets (project, position, name) VALUES ($project, $position, $name)",
            )
            .run({ project, position, name });
        });
      })
      .immediate();
  }

  /** Stores the quality score of a card; a card keeps its first score. */
  recordQualityScore(row: Omit<QualityScoreRow, "at">): void {
    this.#db
      .query(
        `INSERT OR IGNORE INTO quality_scores (card_id, scope, simplicity, test_quality,
          scope_reason, simplicity_reason, test_quality_reason, error, judge_model,
          rubric_version, at)
         VALUES ($card_id, $scope, $simplicity, $test_quality, $scope_reason,
          $simplicity_reason, $test_quality_reason, $error, $judge_model, $rubric_version, $at)`,
      )
      .run({ ...row, at: this.#clock.now() });
  }

  qualityScore(cardId: string): QualityScoreRow | null {
    const row = this.#db
      .query("SELECT * FROM quality_scores WHERE card_id = $cardId")
      .get({ cardId });
    return row === null ? null : QualityScoreRow.parse(row);
  }

  /** Takes a card off the pin list of one project, e.g. when it is done or canceled. */
  dropPinnedCard(project: string, cardId: string): void {
    this.#db
      .query("DELETE FROM card_pins WHERE project = $project AND card_id = $cardId")
      .run({ project, cardId });
  }

  /** The first row of a card in `listTrackerCards` order, or undefined. */
  trackerCardById(linearId: string): TrackerCardRow | undefined {
    const row = this.#db
      .query(
        "SELECT * FROM tracker_cards WHERE linear_id = $id ORDER BY connection, linear_id LIMIT 1",
      )
      .get({ id: trackerIdOf(linearId) });
    return row === null ? undefined : TrackerCardRow.parse(row);
  }

  /** Every cached row of a tracker id, newest first: one per connection that cached it. */
  trackerCardRowsById(linearId: string): TrackerCardRow[] {
    const rows = this.#db
      .query("SELECT * FROM tracker_cards WHERE linear_id = $id ORDER BY refreshed_at DESC")
      .all({ id: linearId });
    return z.array(TrackerCardRow).parse(rows);
  }

  /**
   * The row of a card that a map built from `listTrackerCards` by `linear_id` holds: the last
   * by connection. Undefined when the card has no row.
   */
  trackerCardRow(linearId: string): TrackerCardRow | undefined {
    const row = this.#db.query(TRACKER_CARD_ROW_SQL).get(trackerIdOf(linearId));
    return row === null ? undefined : TrackerCardRow.parse(row);
  }

  listTrackerCards(): TrackerCardRow[] {
    const rows = this.#db.query("SELECT * FROM tracker_cards ORDER BY connection, linear_id").all();
    return z.array(TrackerCardRow).parse(rows);
  }

  /** Saves the card text, replacing the row of the same card and connection. */
  saveCardText(row: CardTextRow): void {
    const r = CardTextRow.parse(row);
    this.#db
      .transaction(() => {
        this.#db
          .query(
            `INSERT OR REPLACE INTO card_texts (card_id, connection, title, description, saved_at)
           VALUES ($card_id, $connection, $title, $description, $saved_at)`,
          )
          .run(r);
        writeCriteria(this.#db, r.card_id, r.connection, r.description);
        onCardText(this.#db, this.#clock.now(), r.card_id, r.title, r.description);
      })
      .immediate();
  }

  /** The two-level state row of a card; null when no text of it was saved. */
  cardState(card: string): CardStateRow | null {
    return readCardState(this.#db, card);
  }

  /** True when the card's current text has a passed spec review. */
  specPassed(card: string): boolean {
    return specPassedRow(readCardState(this.#db, card));
  }

  /** Applies a spec verdict read at text revision `rev`; false when the text moved on. */
  applySpecVerdict(card: string, rev: number, verdict: "PASS" | "FAIL"): boolean {
    const run = (): boolean => onSpecVerdict(this.#db, this.#clock.now(), card, rev, verdict);
    return this.#db.inTransaction ? run() : this.#db.transaction(run).immediate();
  }

  /** A spec-cap decision on the card: see `onSpecDecision`. */
  applySpecDecision(card: string, choice: string): boolean {
    if (choice !== "split" && choice !== "scope" && choice !== "waive") return false;
    const run = (): boolean => onSpecDecision(this.#db, this.#clock.now(), card, choice);
    return this.#db.inTransaction ? run() : this.#db.transaction(run).immediate();
  }

  /**
   * The criteria of the card text that `latestCardText` picks: its records (none when the section
   * is empty or absent), the reason they do not validate, or `no-text` when no text was saved.
   */
  criteriaOf(card: string): StoredCriteria {
    const text = this.#db
      .query(
        `SELECT connection, criteria_error FROM card_texts WHERE card_id = $card
         ORDER BY saved_at DESC, connection LIMIT 1`,
      )
      .get({ card });
    if (text === null) return { status: "no-text" };
    const t = z
      .strictObject({ connection: z.string(), criteria_error: z.string().nullable() })
      .parse(text);
    if (t.criteria_error !== null) return { status: "error", reason: t.criteria_error };
    const rows = this.#db
      .query(
        "SELECT n, kind, actor, host, repo, tools, run, output, assert FROM card_criteria WHERE card_id = $card AND connection = $connection ORDER BY n",
      )
      .all({ card, connection: t.connection });
    return { status: "records", records: z.array(CRITERIA_ROW).parse(rows) };
  }

  getCardText(card: string, connection: string): CardTextRow | null {
    const row = this.#db
      .query(
        `SELECT ${CARD_TEXT_COLUMNS} FROM card_texts WHERE card_id = $card AND connection = $connection`,
      )
      .get({ card, connection });
    return row === null ? null : CardTextRow.parse(row);
  }

  /** The card's text from the connection that saved it last, or null when none was saved. */
  latestCardText(card: string): CardTextRow | null {
    const row = this.#db
      .query(
        `SELECT ${CARD_TEXT_COLUMNS} FROM card_texts WHERE card_id = $card
         ORDER BY saved_at DESC, connection LIMIT 1`,
      )
      .get({ card });
    return row === null ? null : CardTextRow.parse(row);
  }

  /**
   * Records an open follow-up on a card of the connection and returns its id. With a
   * `requestId` that a row already holds, it adds nothing and returns that row's id.
   */
  addFollowup(connection: string, card: string, text: string, requestId?: string): number {
    const r = FollowupRow.pick({ connection: true, card_id: true, text: true }).parse({
      connection,
      card_id: card,
      text,
    });
    if (requestId !== undefined) {
      const seen = this.#db
        .query("SELECT id FROM followups WHERE request_id = $requestId")
        .get({ requestId });
      if (seen !== null) return FollowupRow.pick({ id: true }).parse(seen).id;
    }
    const res = this.#db
      .query(
        `INSERT INTO followups (card_id, connection, text, status, added_at, request_id)
         VALUES ($card_id, $connection, $text, 'open', $at, $requestId)`,
      )
      .run({ ...r, at: this.#clock.now(), requestId: requestId ?? null });
    return Number(res.lastInsertRowid);
  }

  /** The connection's follow-ups, oldest first; `card` and `openOnly` narrow the list. */
  listFollowups(q: {
    readonly connection: string;
    readonly card?: string | undefined;
    readonly openOnly?: boolean | undefined;
  }): FollowupRow[] {
    const rows = this.#db
      .query(
        `SELECT ${FOLLOWUP_COLUMNS} FROM followups
         WHERE connection = $connection
           AND ($card IS NULL OR card_id = $card)
           AND ($open = 0 OR status = 'open')
         ORDER BY id`,
      )
      .all({ connection: q.connection, card: q.card ?? null, open: q.openOnly === true ? 1 : 0 });
    return z.array(FollowupRow).parse(rows);
  }

  /**
   * Claims an open follow-up of the connection for filing. With `again`, a claim older than
   * STALE_FILING_MS can be taken over. The update and the reads run in one write
   * transaction, so a refusal describes the row as the update saw it.
   */
  claimFollowup(connection: string, id: number, again: boolean): FollowupClaimResult {
    return this.#db
      .transaction((): FollowupClaimResult => {
        const now = this.#clock.now();
        const token = crypto.randomUUID();
        const res = this.#db
          .query(
            `UPDATE followups SET status = 'filing', claim_token = $token, filing_started_at = $now
             WHERE id = $id AND connection = $connection
               AND (status = 'open'
                    OR ($again = 1 AND status = 'filing' AND $now - filing_started_at > $stale))`,
          )
          .run({
            token,
            now,
            id,
            connection,
            again: again ? 1 : 0,
            stale: STALE_FILING_MS,
          });
        const row = this.#db
          .query(
            `SELECT ${FOLLOWUP_COLUMNS} FROM followups WHERE id = $id AND connection = $connection`,
          )
          .get({ id, connection });
        if (res.changes === 1) return { ok: true, token, row: FollowupRow.parse(row) };
        if (row === null) return { ok: false, refusal: { kind: "not-found" } };
        const r = FollowupRow.parse(row);
        switch (r.status) {
          case "filed":
            return { ok: false, refusal: { kind: "filed", filed_card: r.filed_card } };
          case "dropped":
            return { ok: false, refusal: { kind: "dropped" } };
          case "filing": {
            const age = now - (r.filing_started_at ?? now);
            const age_seconds = Math.floor(age / 1000);
            return {
              ok: false,
              refusal: {
                kind: age > STALE_FILING_MS ? "filing-stale" : "filing-fresh",
                age_seconds,
              },
            };
          }
          case "open":
            throw new Error(`follow-up ${id} is open after a claim that changed no row`);
        }
      })
      .immediate();
  }

  /** Marks a follow-up filed as `filedCard` when `token` still holds its claim. */
  finishFiling(connection: string, id: number, token: string, filedCard: string): boolean {
    const res = this.#db
      .query(
        `UPDATE followups SET status = 'filed', filed_card = $card, closed_at = $now,
                claim_token = NULL, filing_started_at = NULL
         WHERE id = $id AND connection = $connection AND status = 'filing' AND claim_token = $token`,
      )
      .run({ id, connection, token, card: filedCard, now: this.#clock.now() });
    return res.changes === 1;
  }

  /** Returns a claimed follow-up to open when `token` still holds its claim. */
  releaseFiling(connection: string, id: number, token: string): boolean {
    const res = this.#db
      .query(
        `UPDATE followups SET status = 'open', claim_token = NULL, filing_started_at = NULL
         WHERE id = $id AND connection = $connection AND status = 'filing' AND claim_token = $token`,
      )
      .run({ id, connection, token });
    return res.changes === 1;
  }

  /**
   * Drops an open follow-up of the connection in one update, or one whose filing claim is
   * stale; any other row is left as it is.
   */
  dropFollowup(connection: string, id: number, reason: string): FollowupDropResult {
    return this.#db
      .transaction((): FollowupDropResult => {
        const res = this.#db
          .query(
            `UPDATE followups SET status = 'dropped', drop_reason = $reason, closed_at = $now,
                    claim_token = NULL, filing_started_at = NULL
             WHERE id = $id AND connection = $connection
               AND (status = 'open'
                    OR (status = 'filing' AND $now - filing_started_at > $stale))`,
          )
          .run({ id, connection, reason, now: this.#clock.now(), stale: STALE_FILING_MS });
        if (res.changes === 1) return { kind: "dropped" };
        const row = this.#db
          .query("SELECT status FROM followups WHERE id = $id AND connection = $connection")
          .get({ id, connection });
        if (row === null) return { kind: "not-found" };
        const status = FollowupRow.pick({ status: true }).parse(row).status;
        if (status === "filing") {
          return {
            kind: "being-filed",
            message: `follow-up ${id} is being filed; it cannot be dropped until it has been filing for more than 10 minutes`,
          };
        }
        if (status === "open") {
          throw new Error(`follow-up ${id} is open after a drop that changed no row`);
        }
        return { kind: "not-open", status };
      })
      .immediate();
  }

  /**
   * Claims the closeout comment of the newest landing of a card for `connection`: each
   * landing has its own closeout, as the tick's closeout flag reads it. The checks and the
   * `card.closeout` event run in one write transaction, so two callers cannot both claim.
   * A claim is live until a later `card.closeout-failed` event releases it. The claim keeps
   * the closeout text when one is given, so the card's final summary stays on record.
   */
  claimCloseout(
    card: string,
    connection: string,
    text?: string,
  ): "claimed" | "not-landed" | "already" {
    return this.#db
      .transaction((): "claimed" | "not-landed" | "already" => {
        const mine = this.cardEvents(card).filter((e) => {
          const c = e.data.connection;
          return c === undefined || c === connection;
        });
        // An already-satisfied finish has no landing: its `card.done` anchors the closeout.
        const landing = mine.findLast(
          (e) =>
            e.kind === "card.landed" ||
            (e.kind === "card.done" && typeof e.data.satisfied === "string"),
        );
        if (landing === undefined) return "not-landed";
        // A closeout from before the newest landing is of the earlier landing: the tick
        // flags this landing until it has its own.
        const last = mine.findLast(
          (e) =>
            e.id > landing.id && (e.kind === "card.closeout" || e.kind === "card.closeout-failed"),
        );
        if (last?.kind === "card.closeout") return "already";
        this.appendEvent("card.closeout", {
          card,
          connection,
          ...(text === undefined ? {} : { text }),
        });
        return "claimed";
      })
      .immediate();
  }

  /**
   * Records the waiver of one criterion of a card at its landed commit as a `pmv.waived`
   * event. `refusal` (the eligibility check, which reads the landing, the stored verdict and
   * the card text) runs inside the write transaction with the duplicate check and the
   * append, so the verdict it judged is the one the waiver is recorded for, and two callers
   * cannot both claim. The stored verdict is never touched.
   */
  claimPmvWaiver(
    w: {
      readonly card: string;
      readonly criterion: number;
      readonly reason: string;
      readonly by: string;
      /** True when the owner ordered the waiver; `reason` is then the owner's quote. */
      readonly owner_order?: boolean;
      /** The evidence text the stored check gave the criterion when it failed. */
      readonly failed_evidence?: string;
      /** The standing decision that let an EM session waive. */
      readonly decision?: string;
      /** SHA-256 of the criterion's block in the card text the waiver accepted. */
      readonly criterion_hash?: string;
    },
    refusal: () => string | null,
    /** The landed commit when HQ holds it (a worker); unset, this store's own landing. */
    landed?: string,
    /**
     * The `seq` of HQ's newest landing (a worker). A waiver recorded at another `seq` is of an
     * earlier landing. The worker's event ids are its own, so they cannot be compared with HQ's.
     */
    landingSeq?: number,
  ): PmvWaiverClaim {
    return this.#db
      .transaction((): PmvWaiverClaim => {
        const commit = landed ?? this.landingCommit(CardId.parse(w.card));
        if (commit === null) return { kind: "refused", why: `${w.card} has no landing` };
        const unread = this.undeliveredCannotJudge(w.card, commit);
        if (unread !== null)
          return {
            kind: "refused",
            why: `the CANNOT_JUDGE report ${unread} of ${w.card} has not reached the team lead; run devd tick first, then waive`,
          };
        const own = this.eventWhere("card.landed", { card: w.card }, "newest");
        const seq = landingSeq ?? seqOf(own);
        const dup = this.#waiverOfLanding(w.card, commit, w.criterion, landingSeq, own?.id ?? 0);
        if (dup !== undefined) return this.#repeatedWaiver(dup, commit);
        const why = refusal();
        if (why !== null) return { kind: "refused", why };
        const id = this.appendEvent("pmv.waived", {
          ...w,
          commit,
          ...(seq === undefined ? {} : { landing: seq }),
        });
        this.#db.query("UPDATE events SET cleanup_pending = 1 WHERE id = $id").run({ id });
        return { kind: "claimed", commit };
      })
      .immediate();
  }

  /** The answer to a waiver claim that an earlier `pmv.waived` of the same criterion matches. */
  #repeatedWaiver(dup: EventRow, commit: string): PmvWaiverClaim {
    if (this.cleanupPendingOf(dup.id) === 0) return { kind: "already", commit };
    return {
      kind: "resume",
      commit,
      reason: String(dup.data.reason),
      by: String(dup.data.by),
      owner_order: dup.data.owner_order === true,
      ...(typeof dup.data.decision === "string" ? { decision: dup.data.decision } : {}),
    };
  }

  /**
   * The card's `pmv.waived` of the criterion at `commit` that counts for its newest landing. With
   * `landingSeq` (a worker, whose event ids are its own) a waiver recorded at another `seq` is
   * of an earlier landing; else the events at or below `floor`, the newest `card.landed`, are.
   */
  #waiverOfLanding(
    card: string,
    commit: string,
    criterion: number,
    landingSeq: number | undefined,
    floor: number,
  ): EventRow | undefined {
    const from = landingSeq === undefined ? floor : 0;
    const ended = this.cardEventsOfKind(card, "pmv.unwaived").filter(
      (e) => e.data.commit === commit && e.data.criterion === criterion,
    );
    return this.cardEventsOfKind(card, "pmv.waived").find((e) => {
      if (e.id <= from || e.data.commit !== commit || e.data.criterion !== criterion) return false;
      if (ended.some((u) => u.id > e.id)) return false;
      if (landingSeq === undefined) return true;
      // A waiver recorded before landings carried a `seq` is of the first landing.
      return (typeof e.data.landing === "number" ? e.data.landing : 1) === landingSeq;
    });
  }

  /** 1 when the follow-up cleanup of the `pmv.waived` event has not finished, else 0. */
  cleanupPendingOf(eventId: number): number {
    return z
      .strictObject({ p: z.number() })
      .parse(
        this.#db
          .query("SELECT cleanup_pending AS p FROM events WHERE id = $id")
          .get({ id: eventId }),
      ).p;
  }

  /**
   * Marks the follow-up cleanup of a card's waiver at a commit as finished. False when it
   * was already finished, so only one of two overlapping runs goes on to post the comment.
   */
  finishPmvWaiverCleanup(card: string, criterion: number, commit: string): boolean {
    const res = this.#db
      .query(
        `UPDATE events SET cleanup_pending = 0
         WHERE kind = 'pmv.waived' AND json_extract(data, '$.card') = $card
           AND json_extract(data, '$.criterion') = $criterion
           AND json_extract(data, '$.commit') = $commit
           AND cleanup_pending = 1`,
      )
      .run({ card, criterion, commit });
    return res.changes > 0;
  }

  /**
   * Records a worker's outcome in one write transaction: the session checks, the
   * `card.done` or `card.blocked` event, the `outcomes` row and the session exit. A repeat
   * of the same `outcome_id` with the same content returns the first event id and writes
   * nothing; with other content it is refused. Any throw rolls back all of it.
   */
  recordOutcome(req: OutcomeRequest): { event_id: number; repeated: boolean } {
    const data = EventData.parse(req.data);
    const { outcome_id, card, session_id, attempt, form, reason } = req;
    // The ask of a block steers its stop only: a retry may send a new ask, with the same content.
    const { ask: _ask, ...stored } = data;
    const content = canonicalJson({ card, session_id, attempt, form, data: stored, reason });
    return this.#db
      .transaction((): { event_id: number; repeated: boolean } => {
        const prior = z
          .strictObject({ event_id: z.number().int(), content: z.string() })
          .nullable()
          .parse(
            this.#db
              .query("SELECT event_id, content FROM outcomes WHERE outcome_id = $id")
              .get({ id: outcome_id }),
          );
        if (prior !== null) {
          if (prior.content !== content) {
            throw new Error(`outcome ${outcome_id} was recorded with other content`);
          }
          return { event_id: prior.event_id, repeated: true };
        }
        this.#checkOutcome(req, data);
        const event_id = this.appendEvent(OUTCOME_EVENT[form], stored);
        if (form === "done") this.sendEmNotice(card);
        if (form === "blocked" && session_id !== null)
          this.recordBlockedStop(session_id, card, String(data.reason ?? reason), data.ask);
        this.#db
          .query("INSERT INTO outcomes (outcome_id, event_id, content) VALUES ($id, $event, $c)")
          .run({ id: outcome_id, event: event_id, c: content });
        if (session_id !== null) this.recordSessionExit(session_id, reason);
        return { event_id, repeated: false };
      })
      .immediate();
  }

  /**
   * Ends everything under a card that ended (`how`: Done or canceled), in one transaction. Each
   * `running` or `stopped` session of the card moves to ended/card-closed; a session that is
   * already `ended` stays. Each open ask that the card or one of those sessions owns closes with
   * the reason `card-finished`. The repair backoff and the resume backoff of the card and its
   * sessions are deleted, and one `card.ended` event is written. A second call writes nothing.
   * `unless` runs in the same transaction: when it is true (devd landed the card and its own
   * record does not accept the landing), nothing is written. Returns the ended session ids;
   * the ids of a call that found nothing to end are empty.
   */
  endCard(card: string, how: "done" | "canceled", unless?: () => boolean): string[] {
    return this.atomicallyNow(() => {
      if (unless?.() === true) return [];
      const all = this.listSessions().filter((s) => s.card_id === card);
      // A release session stays while another card of its release has no verdict.
      const live = all.filter(
        (s) => s.state !== "ended" && !(how === "done" && this.#releaseWaits(s, card)),
      );
      const ids = live.map((s) => s.session_id);
      // The backoffs of the card are kept under the card id and under the id of a session.
      const keys = JSON.stringify([card, ...all.map((s) => s.session_id)]);
      const asks = z
        .array(z.strictObject({ id: z.number() }))
        .parse(
          this.#db
            .query(
              `SELECT id FROM messages
               WHERE type = 'ask' AND closed_at IS NULL
                 AND (card_id = $card OR from_addr IN (SELECT value FROM json_each($ids)))
               ORDER BY id`,
            )
            .all({ card, ids: JSON.stringify(all.map((s) => s.session_id)) }),
        )
        .map((r) => r.id);
      const held = z.strictObject({ n: z.number() }).parse(
        this.#db
          .query(
            `SELECT (SELECT COUNT(*) FROM repair_backoff
                       WHERE card_id IN (SELECT value FROM json_each($keys)))
                    + (SELECT COUNT(*) FROM resume_backoff
                       WHERE session_id IN (SELECT value FROM json_each($keys))) AS n`,
          )
          .get({ keys }),
      ).n;
      const blockers = this.listBlockers().filter((b) => sameCard(b.card, card));
      if (ids.length === 0 && asks.length === 0 && held === 0 && blockers.length === 0) return [];
      for (const s of live) this.moveSession(s.session_id, s.seq, "ended", "card-closed", how);
      // Each open blocker of the card closes with the closing kind `card-ended`; nothing reopens it.
      for (const b of blockers) this.closeBlocker(b.id, `the card ended (${how})`, "card-ended");
      const at = this.#clock.now();
      for (const id of asks) this.#writeClose(id, at, "card-finished", "AND closed_at IS NULL");
      this.#db
        .query("DELETE FROM repair_backoff WHERE card_id IN (SELECT value FROM json_each($keys))")
        .run({ keys });
      this.#db
        .query(
          "DELETE FROM resume_backoff WHERE session_id IN (SELECT value FROM json_each($keys))",
        )
        .run({ keys });
      this.appendEvent("card.ended", { card, how, sessions: ids, asks });
      return ids;
    });
  }

  /** True for the verifier session of a release that another card of its release still waits on. */
  #releaseWaits(session: SessionRow, card: string): boolean {
    if (session.verifier !== true) return false;
    const cards: unknown = this.eventWhere(
      "verify.batch",
      { session: session.session_id },
      "newest",
    )?.data.cards;
    if (!Array.isArray(cards)) return false;
    return cards.some(
      (c) =>
        c?.card !== card &&
        typeof c?.card === "string" &&
        typeof c.commit === "string" &&
        this.newestLanding(c.card)?.commit === c.commit &&
        this.getPmvVerdict(c.card, c.commit) === null,
    );
  }

  /** The cards that own an open ask, or whose session sent one: the cards a card end must close. */
  cardsOwningOpenAsk(): string[] {
    return z
      .array(z.strictObject({ card: z.string() }))
      .parse(
        this.#db
          .query(
            `SELECT card_id AS card FROM messages
               WHERE type = 'ask' AND closed_at IS NULL AND card_id IS NOT NULL
             UNION
             SELECT s.card_id AS card FROM messages m
               JOIN sessions s ON s.session_id = m.from_addr
               WHERE m.type = 'ask' AND m.closed_at IS NULL AND s.card_id IS NOT NULL
             ORDER BY card`,
          )
          .all(),
      )
      .map((r) => r.card);
  }

  /**
   * A blocked Engineer stops waiting for the answer to the ask of its block: the stop, with the
   * condition `reply:<ask id>`, is one event written with the block, so no blocked stop lacks its
   * ask id. `ask` is the id the block was given, an ask of this session, answered or not (a reply that came
   * first is seen by the next pass); with none, no
   * stop is written. A verifier is not an Engineer of the card: it gets none. A second call for the
   * same run writes nothing.
   */
  recordBlockedStop(sessionId: string, card: string, reason: string, ask: unknown): void {
    this.atomicallyNow(() => {
      const row = this.#liveSession(sessionId);
      if (row === null || row.role !== "engineer" || row.verifier === true || row.project == null)
        return;
      const since = row.resumed_at ?? row.started_at;
      const done = this.eventWhere(
        "tick.wait-stop",
        { session: sessionId, rule: "blocked" },
        "newest",
      );
      if (done !== null && done.at >= since) return;
      const given = typeof ask === "string" || typeof ask === "number" ? Number(ask) : NaN;
      const sent = Number.isInteger(given) ? this.getMessage(given) : null;
      const usable = sent !== null && sent.type === "ask" && sent.from_addr === sessionId;
      // A block with no ask of its own (the ask failed to store) stays a block: nothing to wait on.
      if (!usable) return;
      const id = given;
      this.appendEvent("tick.wait-stop", {
        session: sessionId,
        card,
        project: row.project,
        until: null,
        reason,
        started: this.#clock.now(),
        rule: "blocked",
        hand: false,
        condition: { kind: "reply", ref: String(id) },
      });
    });
  }

  /** Throws a refusal naming the first check of a new outcome that fails. */
  #checkOutcome(req: OutcomeRequest, data: Record<string, z.core.util.JSONType>): void {
    const { card, session_id, attempt, form, reason } = req;
    if (!Object.hasOwn(OUTCOME_EVENT, form)) throw new Error(`form ${String(form)} is unknown`);
    if (reason !== (form === "held" ? "done" : form))
      throw new Error(`reason ${reason} is not the exit of form ${form}`);
    if ((session_id === null) !== (attempt === null)) {
      throw new Error("session_id and attempt must both be set or both be null");
    }
    if (data.card !== card) throw new Error(`data.card is not the card ${card}`);
    if ((data.session ?? null) !== session_id)
      throw new Error("data.session is not the session_id");
    if (session_id === null) return;
    const row = this.#liveSession(session_id);
    if (row === null) throw new Error(`session ${session_id} is unknown`);
    if (row.card_id !== card) throw new Error(`session ${session_id} is not of card ${card}`);
    if (row.role !== "engineer") throw new Error(`session ${session_id} is not an engineer`);
    if (attempt !== this.sessionAttempt(session_id)) {
      throw new Error(`attempt ${attempt} is not the current attempt of ${session_id}`);
    }
  }

  /** Records that the live closeout claim of a card was posted to the tracker. */
  markCloseoutPosted(card: string, connection: string): void {
    this.appendEvent("card.closeout-posted", { card, connection });
  }

  /** True when the live closeout claim of a card was posted since it was made. */
  closeoutPosted(card: string, connection: string): boolean {
    const mine = this.cardEvents(card).filter((e) => {
      const c = e.data.connection;
      return c === undefined || c === connection;
    });
    const claim = mine.findLast((e) => e.kind === "card.closeout");
    return (
      claim !== undefined && mine.some((e) => e.id > claim.id && e.kind === "card.closeout-posted")
    );
  }

  /** Releases the closeout claim of a card after its tracker call failed. */
  releaseCloseout(card: string, connection: string): void {
    this.appendEvent("card.closeout-failed", { card, connection });
  }

  /** The matrix attempts of a version: how many, whether one succeeded, whether one is open. */
  #matrixState(version: string, openMs: number) {
    const attempts = this.eventsOfKind("tick.matrix-attempt").filter(
      (e) => e.data.version === version,
    );
    const launches = this.eventsOfKind("tick.matrix-launch");
    const runs = this.eventsOfKind("matrix.run").filter((e) => e.data.version === version);
    const now = this.#clock.now();
    let open = false;
    let succeeded = false;
    for (const a of attempts) {
      const launch = launches.findLast((l) => l.data.attempt === a.data.attempt);
      if (launch !== undefined && launch.data.launched !== true) continue;
      const ended = runs.find((r) => r.data.attempt === a.data.attempt);
      if (ended === undefined) open ||= now - a.at < openMs;
      else if (matrixPassed(ended.data)) succeeded = true;
    }
    return { attempts: attempts.length, succeeded, open };
  }

  /**
   * Reserves one matrix attempt of a version: appends `tick.matrix-attempt` and returns true
   * only when no attempt of the version succeeded, fewer than `MATRIX_MAX_ATTEMPTS` exist and
   * none is open. The read and the append run in one `BEGIN IMMEDIATE` transaction, so two
   * passes make one attempt. `afterRead` is a test seam, called after the read.
   */
  reserveMatrixAttempt(
    version: string,
    attempt: string,
    openMs: number,
    afterRead?: () => void,
  ): boolean {
    const run = this.#db.transaction((): boolean => {
      const { attempts, succeeded, open } = this.#matrixState(version, openMs);
      if (succeeded) return false;
      afterRead?.();
      if (open || attempts >= MATRIX_MAX_ATTEMPTS) return false;
      this.appendEvent("tick.matrix-attempt", { version, attempt });
      return true;
    });
    return run.immediate();
  }

  /**
   * Claims the deploy of a commit for a project: appends one `deploy.launch` and returns it.
   * Returns null when a run of any project of `group` (the projects that share the deploy; the
   * project itself by default) has no result yet, or the commit has a launch of this attempt or a
   * later one from any of them. The reads and the append run in one `BEGIN IMMEDIATE`
   * transaction, so of two processes exactly one gets the claim. `afterRead` is a test seam.
   * `why` adds fields (the reason) to the event.
   */
  claimDeploy(
    project: string,
    commit: string,
    attempt = 1,
    afterRead?: () => void,
    why?: Record<string, unknown>,
    group: readonly string[] = [project],
  ): DeployRun | null {
    const run = this.#db.transaction(() => {
      const blocked = this.#db
        .query(DEPLOY_CLAIM_BLOCKED_SQL)
        .get({ group: JSON.stringify(group), commit, attempt });
      afterRead?.();
      if (blocked !== null) return null;
      const claim = { project, commit, attempt };
      this.appendEvent("deploy.launch", why === undefined ? claim : { ...claim, ...why });
      return claim;
    });
    return run.immediate();
  }

  /**
   * Appends `deploy.result` for a (project, commit, attempt) only when none exists for it;
   * returns whether it appended. The read and the append run in one `BEGIN IMMEDIATE`
   * transaction, so a run has one result.
   */
  appendDeployResultOnce(
    result: DeployRun & { readonly exit: number; readonly output: string },
  ): boolean {
    const run = this.#db.transaction(() => {
      const found = this.#db
        .query(
          `SELECT 1 FROM events WHERE kind = 'deploy.result'
           AND json_extract(data, '$.project') = $project
           AND json_extract(data, '$.commit') = $commit
           AND json_extract(data, '$.attempt') = $attempt LIMIT 1`,
        )
        .get({ project: result.project, commit: result.commit, attempt: result.attempt });
      if (found !== null) return false;
      this.appendEvent("deploy.result", { ...result });
      return true;
    });
    return run.immediate();
  }

  /**
   * True when a full-stage verification of any card passed on the tree. The proof is the
   * verifications row of a verify that ran on this machine, or the `verify.attempt` event a
   * worker's verify sent here. An event with no stage is not a proof. Only a proof of the
   * same repo counts; an event with no `repo_key` is a proof of the repo `''`.
   */
  hasFullPassOfTree(treeId: string, repoKey = ""): boolean {
    const row = this.#db
      .query(
        `SELECT 1 FROM verifications
          WHERE stage = 'full' AND passed = 1 AND tree_id = $tree AND repo_key = $key LIMIT 1`,
      )
      .get({ tree: treeId, key: repoKey });
    if (row !== null) return true;
    const event = this.#db
      .query(
        `SELECT 1 FROM events
          WHERE kind = 'verify.attempt' AND json_extract(data, '$.tree') = $tree
            AND json_extract(data, '$.stage') = 'full'
            AND json_extract(data, '$.outcome') = 'passed'
            AND COALESCE(json_extract(data, '$.repo_key'), '') = $key LIMIT 1`,
      )
      .get({ tree: treeId, key: repoKey });
    return event !== null;
  }

  /**
   * The failed verifies of a card since its last reset, and the verifies admitted and not
   * yet settled. A settle for a verify admitted before a reset is ignored.
   */
  verifyBudget(card: CardId, limit = VERIFY_FAIL_CAP): VerifyBudget {
    const id = CardId.parse(card);
    const reset = z.strictObject({ at: z.number().int().nullable() }).parse(
      this.#db
        .query(
          `SELECT MAX(id) AS at FROM events
             WHERE kind = 'verify.reset' AND json_extract(data, '$.card') = $card`,
        )
        .get({ card: id }),
    ).at;
    const { failures, open } = this.#verifyRows(id, reset ?? 0);
    return { failures, running: open.size, blocked: failures >= limit };
  }

  /**
   * True when a reset would change the card: it refuses verifies (failed and running verifies
   * reach the cap), and it has a failed verify or a running row that the reset would end.
   */
  verifyResettable(card: CardId, limit = VERIFY_FAIL_CAP): boolean {
    const id = CardId.parse(card);
    const reset = z.strictObject({ at: z.number().int().nullable() }).parse(
      this.#db
        .query(
          `SELECT MAX(id) AS at FROM events
             WHERE kind = 'verify.reset' AND json_extract(data, '$.card') = $card`,
        )
        .get({ card: id }),
    ).at;
    const { failures, open } = this.#verifyRows(id, reset ?? 0);
    if (failures + open.size < limit) return false;
    const cutoff = this.#clock.now() - STALE_VERIFY_MS;
    const dead = [...open.values()].some(
      ({ at, pid }) => at < cutoff || (pid !== null && !processAlive(pid)),
    );
    return failures > 0 || dead;
  }

  /**
   * Reads the verify events of a card: the failures of verifies admitted after the event
   * id `reset`, and every admitted verify not yet settled, mapped to the time it started.
   */
  #verifyRows(
    id: CardId,
    reset: number,
  ): { failures: number; open: Map<number, { at: number; pid: number | null }> } {
    const rows = this.#db
      .query(
        `SELECT id, at, kind, json_extract(data, '$.admitted') AS admitted,
                json_extract(data, '$.pid') AS pid FROM events
         WHERE kind IN ('verify.admitted', 'verify.failed', 'verify.released')
           AND json_extract(data, '$.card') = $card ORDER BY id`,
      )
      .all({ card: id })
      .map((r) =>
        z
          .strictObject({
            id: z.number().int(),
            at: z.number(),
            kind: z.string(),
            admitted: z.number().int().nullable(),
            pid: z.number().int().nullable(),
          })
          .parse(r),
      );
    const open = new Map(
      rows.filter((r) => r.kind === "verify.admitted").map((r) => [r.id, { at: r.at, pid: r.pid }]),
    );
    let failures = 0;
    for (const r of rows) {
      if (r.kind === "verify.admitted" || r.admitted === null || !open.delete(r.admitted)) continue;
      if (r.kind === "verify.failed" && r.admitted > reset) failures++;
    }
    return { failures, open };
  }

  /**
   * Admits one verify of the card, in one transaction with the count. It is refused when the
   * card already has an unsettled verify that runs (its pid is alive, or it stored no pid and
   * is younger than `STALE_VERIFY_MS`), and when the failures and the verifies still running
   * already reach the cap. An admitted verify is settled with `settleVerify`.
   */
  admitVerify(
    card: CardId,
    pid: number = process.pid,
    limit = VERIFY_FAIL_CAP,
    isAlive: (pid: number) => boolean = processAlive,
  ): {
    readonly admitted: number | null;
    readonly budget: VerifyBudget;
    /** Set when the refusal is a verify of this card that still runs; its pid, or null if unknown. */
    readonly alreadyRunning?: { readonly pid: number | null };
  } {
    const id = CardId.parse(card);
    return this.#db
      .transaction(() => {
        const budget = this.verifyBudget(id, limit);
        const cutoff = this.#clock.now() - STALE_VERIFY_MS;
        for (const { at, pid: other } of this.#verifyRows(id, 0).open.values())
          if (other === null ? at >= cutoff : isAlive(other))
            return { admitted: null, budget, alreadyRunning: { pid: other } };
        if (budget.failures + budget.running >= limit) return { admitted: null, budget };
        const admitted = this.appendEvent("verify.admitted", { card: id, pid });
        return { admitted, budget: { ...budget, running: budget.running + 1 } };
      })
      .immediate();
  }

  /** The admitted verifies of a card not yet settled, with the pid each one stored. */
  openVerifies(card: CardId): { readonly admitted: number; readonly pid: number | null }[] {
    const id = CardId.parse(card);
    return [...this.#verifyRows(id, 0).open].map(([admitted, { pid }]) => ({ admitted, pid }));
  }

  /**
   * True when a run of `command` for `card` is in flight: the newest `command.started` has no
   * later end event and its process is alive, or, for `verify`, an admitted verify is open. A
   * start with no pid counts for `STALE_VERIFY_MS`; one from another host (its pid cannot be
   * tested here) counts while the session that started it is not gone.
   */
  commandInFlight(card: CardId, command: string): boolean {
    const id = CardId.parse(card);
    if (command === "verify" && this.openVerifies(id).length > 0) return true;
    const match = { card: id, command };
    const started = this.eventWhere("command.started", match, "newest");
    if (started === null) return false;
    const ended = this.eventWhere(["command.ok", "command.failed"], match, "newest");
    if (ended !== null && ended.id > started.id) return false;
    const pid = typeof started.data.pid === "number" ? started.data.pid : null;
    const local = started.data.host === hostname();
    if (pid !== null && local) return processAlive(pid);
    if (pid !== null) {
      // HQ cannot test a pid of a worker, so the run lives while the session that started it does.
      const row = this.#liveSession(String(started.data.session));
      return row !== null && row.status !== "gone";
    }
    return started.at >= this.#clock.now() - STALE_VERIFY_MS;
  }

  /**
   * Releases one admitted verify whose process is gone. The check that it is still unsettled
   * and the append run in one transaction; it returns whether it appended.
   */
  releaseVerifyOpen(card: CardId, admitted: number): boolean {
    const id = CardId.parse(card);
    return this.#db
      .transaction(() => {
        if (!this.#verifyRows(id, 0).open.has(admitted)) return false;
        this.appendEvent("verify.released", { card: id, admitted, reason: "process gone" });
        return true;
      })
      .immediate();
  }

  /**
   * Settles an admitted verify: a failed one adds 1 to the count, any other adds nothing.
   * A `reason` is stored on the event.
   */
  settleVerify(
    card: CardId,
    admitted: number,
    failed: boolean,
    reason?: string,
    limit = VERIFY_FAIL_CAP,
  ): VerifyBudget {
    const id = CardId.parse(card);
    return this.#db
      .transaction(() => {
        this.appendEvent(failed ? "verify.failed" : "verify.released", {
          card: id,
          admitted,
          ...(reason === undefined ? {} : { reason }),
        });
        return this.verifyBudget(id, limit);
      })
      .immediate();
  }

  /**
   * Clears the failed-verify count and the block of a card, and writes one `verify.reset`
   * event. A verify still running is dead when it started more than `STALE_VERIFY_MS` ago, or when
   * it stored the id of its process and that process is gone from this host: it
   * ends as failed with the reason `expired by reset`, before the reset, so it is not counted.
   * A younger running verify is kept. Returns how many rows ended and how many were kept.
   */
  resetVerifyBudget(card: CardId): { readonly expired: number; readonly kept: number } {
    const id = CardId.parse(card);
    return this.#db.transaction(() => this.#resetVerify(id, {})).immediate();
  }

  /** The body of a verify reset; the caller holds the write transaction. */
  #resetVerify(
    id: CardId,
    extra: Record<string, z.core.util.JSONType>,
  ): { readonly expired: number; readonly kept: number } {
    const cutoff = this.#clock.now() - STALE_VERIFY_MS;
    let expired = 0;
    let kept = 0;
    for (const [admitted, { at, pid }] of this.#verifyRows(id, 0).open) {
      if (at < cutoff || (pid !== null && !processAlive(pid))) {
        this.appendEvent("verify.failed", { card: id, admitted, reason: "expired by reset" });
        expired++;
      } else kept++;
    }
    this.appendEvent("verify.reset", { card: id, ...extra });
    return { expired, kept };
  }

  /**
   * Records a request to reset the verify cap of a card by code. The request is for the
   * card's newest `card.blocked` event, and its key is `<card>:<that event id>`. A later
   * call with the same key and a cause fills the cause in. Null when the card has no
   * blocked end.
   */
  requestVerifyReset(card: CardId, cause: string | null): VerifyResetRequest | null {
    const id = CardId.parse(card);
    return this.#db
      .transaction(() => {
        const end = this.cardEvents(id).findLast((e) => e.kind === "card.blocked");
        if (end === undefined) return null;
        const text = cause?.trim() ?? "";
        const key = `${id}:${end.id}`;
        this.appendEvent("verify.reset-request", {
          card: id,
          key,
          end: end.id,
          cause: text === "" ? null : text,
        });
        return this.#resetRequest(key);
      })
      .immediate();
  }

  /** The request with this key: its newest non-empty cause wins. Null when none is stored. */
  #resetRequest(key: string): VerifyResetRequest | null {
    let cause: string | null = null;
    let found: VerifyResetRequest | null = null;
    for (const e of this.eventsOfKind("verify.reset-request")) {
      const { card, end } = e.data;
      if (e.data.key !== key || typeof card !== "string" || typeof end !== "number") continue;
      if (typeof e.data.cause === "string") cause = e.data.cause;
      found = { key, card, end, cause };
    }
    return found;
  }

  /** Every stored verify-reset request, oldest first, one per key. */
  verifyResetRequests(): VerifyResetRequest[] {
    const keys = new Set<string>();
    for (const e of this.eventsOfKind("verify.reset-request"))
      if (typeof e.data.key === "string") keys.add(e.data.key);
    return [...keys].flatMap((k) => this.#resetRequest(k) ?? []);
  }

  #capAlone(req: VerifyResetRequest): boolean {
    const end = this.cardEvents(req.card).find(
      (e) => e.id === req.end && e.kind === "card.blocked",
    );
    return end !== undefined && isVerifyCapReason(String(end.data.reason ?? ""), req.card);
  }

  /** True when the request's blocked end exists and its reason is the verify cap alone. */
  verifyResetCapAlone(req: VerifyResetRequest): boolean {
    return this.#capAlone(req);
  }

  /** True when the request is eligible as it stands: a blocked end, the cap alone, a cause. */
  verifyResetEligible(req: VerifyResetRequest): boolean {
    return this.#capAlone(req) && this.#resetRequest(req.key)?.cause != null;
  }

  /**
   * Claims a request and runs the reset of `devd verify --reset` for it, in one transaction
   * with the `verify.reset` event that carries the card, host, key and cause. The event is the
   * claim: a key resets once, and a card gets one reset by code for its whole life, so a card
   * with any `verify.reset` event is `prior`. The request is read again inside the transaction.
   */
  claimVerifyReset(key: string, host: string): "reset" | "claimed" | "prior" | "ineligible" {
    return this.#db
      .transaction(() => {
        const req = this.#resetRequest(key);
        if (req === null || !this.verifyResetEligible(req)) return "ineligible";
        if (this.eventsOfKind("verify.reset").some((e) => e.data.key === key)) return "claimed";
        if (this.countCardEvents("verify.reset", CardId.parse(req.card)) > 0) return "prior";
        this.#resetVerify(CardId.parse(req.card), { host, key, cause: req.cause });
        return "reset";
      })
      .immediate();
  }

  /**
   * Stores one message and the event `kind` with `key` in one transaction, unless an event of
   * that kind and key exists. True when it stored them.
   */
  sendOnce(
    kind: string,
    data: { readonly key: string; readonly card: string },
    m: {
      type: "message" | "ask";
      to: string;
      text: string;
      card_id?: string;
      class?: string;
      kind: MessageKind;
    },
  ): boolean {
    return this.#db
      .transaction(() => {
        if (this.eventsOfKind(kind).some((e) => e.data.key === data.key)) return false;
        this.addMessageWithEvent({ ...m, from: "devd" }, { kind, data: { ...data } });
        return true;
      })
      .immediate();
  }

  /** Appends one event to the event log, stamped with the injected clock; returns its id. */
  appendEvent(kind: string, data: Record<string, z.core.util.JSONType>): number {
    const k = EventKind.parse(kind);
    const d = EventData.parse(data);
    const text = JSON.stringify(d);
    let at = 0;
    const res = this.#withId("events", (id) => {
      at = this.#clock.now();
      return this.#db
        .query(
          "INSERT INTO events (id, at, kind, data, ev_key) VALUES ($id, $at, $kind, $data, $key)",
        )
        .run({ id, at, kind: k, data: text, key: typeof d.key === "string" ? d.key : null });
    });
    this.#passReads?.noteWrite(k);
    // An outcome of a session ends its stated wait; `devd done` also ends the running total.
    if (
      (k === "card.done" || k === "card.held" || k === "card.blocked") &&
      typeof d.session === "string"
    )
      this.clearWait(d.session, k !== "card.blocked");
    if (PROGRESS_KINDS.has(k)) this.#noteProgress(d);
    return Number(res.lastInsertRowid);
  }

  /** Stores now as the last progress of the session the event names, or of the card's running Engineer. */
  #noteProgress(d: Record<string, unknown>): void {
    if (typeof d.session === "string") {
      this.restartProgress(d.session);
      return;
    }
    if (typeof d.card !== "string") return;
    const row = this.#db
      .query("SELECT session_id FROM sessions WHERE name = $name AND status <> 'gone' LIMIT 1")
      .get({ name: `eng:${d.card}` });
    if (row !== null)
      this.restartProgress(z.object({ session_id: z.string() }).parse(row).session_id);
  }

  /** Sets the last progress of a session to now: its first event, and each resume. */
  restartProgress(sessionId: string): void {
    this.#db
      .query(
        `INSERT INTO session_progress (session_id, at) VALUES ($id, $at)
         ON CONFLICT (session_id) DO UPDATE SET at = excluded.at`,
      )
      .run({ id: sessionId, at: this.#clock.now() });
  }

  /**
   * Sets the idle time of a session that is idle to now, so its idle limits count from now. A
   * session that is not idle stays so, and no event is logged: this is a clock, not a change of state.
   */
  restartIdle(sessionId: string): void {
    this.#db
      .query(
        "UPDATE sessions SET idle_since = $at WHERE session_id = $id AND idle_since IS NOT NULL",
      )
      .run({ id: sessionId, at: this.#clock.now() });
  }

  /** When the session last made progress, in ms; null when it has none stored. */
  progressAt(sessionId: string): number | null {
    const row = this.#db
      .query("SELECT at FROM session_progress WHERE session_id = $id")
      .get({ id: sessionId });
    return row === null ? null : z.object({ at: z.number() }).parse(row).at;
  }

  /**
   * Stores the wait of a session: the reason, the start and the minutes. Minutes of a renewal
   * for the same reason add to the running total; a new reason restarts it. Returns the total.
   */
  setWait(sessionId: string, reason: string, minutes: number | null, until?: string): number {
    return this.atomicallyNow(() => {
      const row = this.#liveSession(sessionId);
      const total =
        (row?.wait_total_reason === reason ? (row.wait_total_minutes ?? 0) : 0) + (minutes ?? 0);
      this.#db
        .query(
          `UPDATE sessions SET wait_reason = $reason, wait_started_at = $at, wait_minutes = $minutes,
             wait_until = $until,
             wait_total_reason = $reason, wait_total_minutes = $total
           WHERE session_id = $id`,
        )
        .run({
          id: sessionId,
          reason,
          at: this.#clock.now(),
          minutes,
          total,
          until: until ?? null,
        });
      return total;
    });
  }

  /**
   * Stores the wait of a session on a reply: one ask to `to` with the text `reason`, then the wait
   * `reply:<ask id>`, in one transaction (the ask comes first because an ask clears the wait). A
   * repeat of the same text, while the ask of the session's current `reply:` wait has no reply,
   * stores no second ask. A failed write leaves neither. Returns the ask id.
   */
  setReplyWait(sessionId: string, to: string, reason: string, minutes: number | null): number {
    return this.atomicallyNow(() => {
      const row = this.#liveSession(sessionId);
      const open = /^reply:([1-9]\d*)$/.exec(row?.wait_until ?? "");
      const earlier = open === null ? null : Number(open[1]);
      const repeat =
        earlier !== null &&
        row?.wait_reason === reason &&
        this.getMessage(earlier)?.from_addr === sessionId &&
        this.firstReplyTo(earlier) === null;
      const id =
        repeat && earlier !== null
          ? earlier
          : this.addMessage({
              kind: "session-ask",
              type: "ask",
              from: sessionId,
              to,
              text: reason,
              card_id: row?.card_id ?? undefined,
            });
      this.setWait(sessionId, reason, minutes, `reply:${id}`);
      return id;
    });
  }

  /** An ask of a session ends its stated wait. */
  #askEndsWait(type: string, from: string): void {
    if (type === "ask") this.clearWait(from, false);
  }

  /** Clears the stored wait of a session; `total` also clears the running total. */
  clearWait(sessionId: string, total: boolean): void {
    this.#db
      .query(
        `UPDATE sessions SET wait_reason = NULL, wait_started_at = NULL, wait_minutes = NULL,
             wait_until = NULL
           ${total ? ", wait_total_reason = NULL, wait_total_minutes = NULL" : ""}
         WHERE session_id = $id`,
      )
      .run({ id: sessionId });
  }

  /**
   * Ends the stored wait of a session whose length has passed and queues its one wake message.
   * Returns true when this call ended the wait: a second call finds none.
   */
  endWait(sessionId: string, conditionHolds = false): boolean {
    return this.atomicallyNow(() => {
      const row = this.#liveSession(sessionId);
      if (
        row === null ||
        row.status === "gone" ||
        row.wait_reason == null ||
        row.wait_started_at == null
      )
        return false;
      // A wait ends by its length, or at once when its condition is known to hold.
      if (
        !conditionHolds &&
        (row.wait_minutes == null ||
          this.#clock.now() < row.wait_started_at + row.wait_minutes * 60_000)
      )
        return false;
      this.clearWait(sessionId, false);
      this.addDevdMessage({
        kind: "wait-ended",
        type: "message",
        from: "tick",
        to: row.name,
        text: `wait ended: ${row.wait_reason}; check it and continue, or run devd waiting again`,
      });
      return true;
    });
  }

  /**
   * Adds a verdict, stamped with the injected clock. Each verdict uses one fix round,
   * or one rebase-review round when `rebase_review` is set. A row with `waivers_seen` is
   * refused with `WaiversChangedError` when the card's waiver count differs from it; the
   * check and the insert run as one step, so a waiver commits before or after the row.
   */
  recordReviewVerdict(row: NewReviewVerdict): void {
    const { waivers_seen, ...r } = NewReviewVerdict.parse(row);
    this.#db
      .transaction(() => {
        if (
          waivers_seen !== undefined &&
          this.findingWaiversForCard(r.card_id).length !== waivers_seen
        ) {
          throw new WaiversChangedError();
        }
        this.#insertReviewVerdict(r);
      })
      .immediate();
  }

  #insertReviewVerdict(r: Omit<z.infer<typeof NewReviewVerdict>, "waivers_seen">): void {
    this.#db
      .query(
        `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at,
          rebase_review, review_tool, review_model, review_model_version, review_input_tokens,
          review_output_tokens)
         VALUES ($card_id, $base_commit, $head_tree, $round, $verdict, $findings, $at,
          $rebase_review, $review_tool, $review_model, $review_model_version,
          $review_input_tokens, $review_output_tokens)`,
      )
      .run({
        card_id: r.card_id,
        base_commit: r.base_commit,
        head_tree: r.head_tree,
        round: r.round,
        verdict: r.verdict,
        findings: r.findings,
        at: this.#clock.now(),
        rebase_review: r.rebase_review ? 1 : 0,
        ...callValues(r.call),
      });
    this.appendEvent("review.verdict", {
      card: r.card_id,
      round: r.round,
      result: r.verdict,
      head: r.head_tree,
      writer: OUTCOME_WRITER,
    });
  }

  /** The latest verdict for exactly this card, base commit and HEAD tree id. */
  latestReviewVerdict(card: string, baseCommit: string, headTree: string): ReviewVerdictRow | null {
    const row = this.#db
      .query(
        `SELECT * FROM review_verdicts
         WHERE card_id = $card AND base_commit = $base AND head_tree = $tree
         AND id > COALESCE((SELECT MAX(json_extract(data, '$.through_id')) FROM events
           WHERE kind = 'review.voided' AND json_extract(data, '$.card') = $card), 0)
         ORDER BY id DESC LIMIT 1`,
      )
      .get({ card, base: baseCommit, tree: headTree });
    return row === null ? null : StoredReviewVerdict.parse(row);
  }

  /** The card's latest verdict for any base and tree: what a re-review checks. */
  latestReviewVerdictForCard(card: string): ReviewVerdictRow | null {
    const row = this.#db
      .query(`SELECT * FROM review_verdicts WHERE card_id = $card
         AND id > COALESCE((SELECT MAX(json_extract(data, '$.through_id')) FROM events
           WHERE kind = 'review.voided' AND json_extract(data, '$.card') = $card), 0)
         ORDER BY id DESC LIMIT 1`)
      .get({ card });
    return row === null ? null : StoredReviewVerdict.parse(row);
  }

  /** All the card's own verdicts (no carried PASS), in id order. */
  reviewVerdictsForCard(card: string): ReviewVerdictRow[] {
    return this.#db
      .query(
        `SELECT * FROM review_verdicts
         WHERE card_id = $card AND carried_from_tree IS NULL ORDER BY id`,
      )
      .all({ card })
      .map((r) => StoredReviewVerdict.parse(r));
  }

  /**
   * The PASS rows a clean rebase carried to a new key, oldest first. They are not review rounds,
   * so `reviewVerdictsForCard` leaves them out; only the report reads them.
   */
  carriedVerdictsForCard(card: string): ReviewVerdictRow[] {
    return this.#db
      .query(
        `SELECT * FROM review_verdicts
         WHERE card_id = $card AND carried_from_tree IS NOT NULL ORDER BY id`,
      )
      .all({ card })
      .map((r) => StoredReviewVerdict.parse(r));
  }

  /** True only when the latest verdict for this exact key is a PASS. */
  reviewPassed(card: string, baseCommit: string, headTree: string): boolean {
    return this.latestReviewVerdict(card, baseCommit, headTree)?.verdict === "PASS";
  }

  /** True when an earlier verdict for the card was reached at a base other than this one. */
  hasVerdictAtOtherBase(card: string, baseCommit: string): boolean {
    const row = this.#db
      .query(
        `SELECT 1 AS found FROM review_verdicts
         WHERE card_id = $card AND base_commit != $base
         AND id > COALESCE((SELECT review_from FROM review_budgets WHERE card_id = $card), 0)
         AND id > COALESCE((SELECT MAX(json_extract(data, '$.through_id')) FROM events
           WHERE kind = 'review.voided' AND json_extract(data, '$.card') = $card), 0) LIMIT 1`,
      )
      .get({ card, base: baseCommit });
    return row !== null;
  }

  /** True when the card has a review row of its newest landing (after `review_from`). */
  hasReviewSinceLanding(card: string): boolean {
    return (
      this.#db
        .query(
          `SELECT 1 AS found FROM review_verdicts
           WHERE card_id = $card
             AND id > COALESCE((SELECT review_from FROM review_budgets WHERE card_id = $card), 0)
           LIMIT 1`,
        )
        .get({ card }) !== null
    );
  }

  reviewBudget(card: string): ReviewBudget {
    const row = this.#db
      .query(
        `SELECT
           (SELECT COUNT(*) FROM review_verdicts
              WHERE card_id = $card AND rebase_review = 0 AND carried_from_tree IS NULL
                AND id > COALESCE((SELECT review_from FROM review_budgets WHERE card_id = $card), 0))
             AS rounds_used,
           COALESCE((SELECT no_verdict_attempts FROM review_budgets WHERE card_id = $card), 0)
             AS no_verdict_attempts,
           (SELECT cap_raised_at FROM review_budgets WHERE card_id = $card) AS cap_raised_at,
           COALESCE((SELECT cap_extra FROM review_budgets WHERE card_id = $card), 0)
             AS cap_extra,
           COALESCE((SELECT rebase_cap_extra FROM review_budgets WHERE card_id = $card), 0)
             AS rebase_cap_extra,
           (SELECT COUNT(*) FROM review_verdicts
              WHERE card_id = $card AND rebase_review = 1 AND carried_from_tree IS NULL
                AND id > COALESCE((SELECT review_from FROM review_budgets WHERE card_id = $card), 0))
             AS rebase_rounds_used,
           (SELECT rebased_at FROM review_budgets WHERE card_id = $card) AS rebased_at`,
      )
      .get({ card });
    return ReviewBudget.parse(row);
  }

  /**
   * Writes the rows of `history` for `card` as they are, ids and every column included, in one
   * transaction, and adds no event. Refused, with nothing written, when the store already holds
   * a review, reply, budget or verification row of the card, or when a row names another card.
   */
  restoreReviewHistory(card: string, history: ReviewHistory): Result<void, string> {
    const h = ReviewHistory.parse(history);
    const rows = [
      ...h.review_verdicts,
      ...h.finding_replies,
      ...(h.review_budget === null ? [] : [h.review_budget]),
      ...h.verifications,
    ];
    if (rows.some((r) => r.card_id !== card))
      return err(`a history row names a card other than ${card}`);
    return this.#db
      .transaction((): Result<void, string> => {
        for (const table of HISTORY_TABLES) {
          const found = this.#db
            .query(`SELECT 1 AS x FROM ${table} WHERE card_id = $card LIMIT 1`)
            .get({ card });
          if (found !== null) return err(`${card} already has rows in ${table}`);
        }
        const insert = (table: string, row: Record<string, string | number | null>) => {
          const cols = Object.keys(row);
          this.#db
            .query(
              `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((c) => `$${c}`).join(", ")})`,
            )
            .run(row);
        };
        for (const r of h.review_verdicts) insert("review_verdicts", r);
        for (const r of h.finding_replies) insert("finding_replies", r);
        if (h.review_budget !== null) insert("review_budgets", h.review_budget);
        for (const r of h.verifications) insert("verifications", r);
        return ok(undefined);
      })
      .immediate();
  }

  /** Counts one review call that ended without a valid verdict. `resetNoVerdictAttempts` clears it. */
  recordNoVerdictAttempt(card: string): void {
    this.#db
      .query(
        `INSERT INTO review_budgets (card_id, no_verdict_attempts) VALUES ($card, 1)
         ON CONFLICT (card_id) DO UPDATE SET no_verdict_attempts = no_verdict_attempts + 1`,
      )
      .run({ card });
  }

  /** Sets the no-verdict count of one card to 0. It changes no other column and adds no row. */
  resetNoVerdictAttempts(card: string): void {
    this.#db
      .query("UPDATE review_budgets SET no_verdict_attempts = 0 WHERE card_id = $card")
      .run({ card });
  }

  /**
   * Adds up to `RAISE_STEP` rounds to the cap of one budget, never past `HARD_CAP`, in one
   * statement: it reads the cap, clamps the step, writes it and returns it, so two callers
   * cannot pass the limit. `applied` is 0 and nothing else changes when the cap is already
   * at the limit. With `to`, the cap becomes exactly `to` (a whole number above the cap and
   * not above `HARD_CAP`; the caller checks it) and nothing changes when the cap is already
   * at or above it.
   */
  addReviewCap(card: string, budget: RaisedBudget, to?: number): CapRaise {
    const column = budget === "fix" ? "cap_extra" : "rebase_cap_extra";
    const base = budget === "fix" ? FIX_ROUND_CAP : REBASE_REVIEW_CAP;
    const flag = budget === "fix" ? "(CASE WHEN cap_raised_at IS NULL THEN 0 ELSE 1 END)" : "0";
    const cap = `(${base} + ${flag} + ${column})`;
    const limit = to === undefined ? HARD_CAP : Math.min(to, HARD_CAP);
    const step =
      to === undefined
        ? `MAX(0, MIN(${RAISE_STEP}, ${HARD_CAP} - ${cap}))`
        : `MAX(0, ${limit} - ${cap})`;
    const scope = budget === "fix" ? "normal" : "rebase";
    const first =
      to === undefined ? Math.min(RAISE_STEP, HARD_CAP - base) : Math.max(0, limit - base);
    const row = this.#db
      .query(
        `INSERT INTO review_budgets (card_id, ${column}, last_cap_applied) VALUES ($card, ${first}, ${first})
         ON CONFLICT (card_id) DO UPDATE SET
           ${column} = ${column} + ${step},
           last_cap_applied = ${step}
         WHERE ${cap} < ${limit}
         RETURNING last_cap_applied AS applied, MIN(${HARD_CAP}, ${cap}) AS cap`,
      )
      .get({ card });
    // No row came back: the cap was at the limit and the statement wrote nothing.
    if (row === null) return { applied: 0, cap: capOf(scope, this.reviewBudget(card)) };
    return z
      .strictObject({ applied: z.number().int().nonnegative(), cap: z.number().int().positive() })
      .parse(row);
  }

  /**
   * Records the card's one cap raise. Returns false, and changes nothing, when the cap
   * was already raised or one more round would pass `HARD_CAP`: the check and the write
   * are one statement.
   */
  raiseReviewCap(card: string): boolean {
    const res = this.#db
      .query(
        `INSERT INTO review_budgets (card_id, cap_raised_at) VALUES ($card, $at)
         ON CONFLICT (card_id) DO UPDATE SET cap_raised_at = excluded.cap_raised_at
         WHERE cap_raised_at IS NULL AND cap_extra + ${FIX_ROUND_CAP} < ${HARD_CAP}`,
      )
      .run({ card, at: this.#clock.now() });
    return res.changes === 1;
  }

  /** The card's finding waivers that count toward a PASS, in id order. */
  findingWaiversForCard(card: string): FindingWaiverRow[] {
    return this.#db
      .query("SELECT * FROM finding_waivers WHERE card_id = $card ORDER BY id")
      .all({ card })
      .map((r) => FindingWaiverRow.parse(r))
      .filter(countsTowardPass);
  }

  /** Every waiver row of the card, a pending or removed one too: it still holds its finding id. */
  #allWaiversForCard(card: string): FindingWaiverRow[] {
    return this.#db
      .query("SELECT * FROM finding_waivers WHERE card_id = $card ORDER BY id")
      .all({ card })
      .map((r) => FindingWaiverRow.parse(r));
  }

  /** The card's waivers whose re-check is still pending, in id order. */
  pendingWaiversForCard(card: string): FindingWaiverRow[] {
    return this.#allWaiversForCard(card).filter((w) => w.recheck === "pending");
  }

  /** A missing row has not started a governed role. A null policy is an explicit legacy binding. */
  leadPolicySnapshot(lane: string, card: string): { policy: string | null } | null {
    return this.#db
      .query<{ policy: string | null }, [string, string]>(
        "SELECT policy FROM lead_policy_snapshots WHERE lane = ? AND card_id = ?",
      )
      .get(lane, card);
  }

  /** Capture once before any governed role starts. Null records the existing launch rules. */
  captureLeadPolicy(lane: string, card: string, policy: string | null): string | null {
    return this.#db
      .transaction(() => {
        const existing = this.leadPolicySnapshot(lane, card);
        if (existing !== null) return existing.policy;
        const started = this.#db
          .query(
            `SELECT 1 FROM sessions WHERE project = ? AND card_id = ? AND role = 'engineer'
         UNION ALL SELECT 1 FROM spec_reviews WHERE card_id = ?
         UNION ALL SELECT 1 FROM review_verdicts WHERE card_id = ?
         UNION ALL SELECT 1 FROM spec_evidence_attempts WHERE card = ? AND project = ? LIMIT 1`,
          )
          .get(lane, card, card, card, card, lane);
        const effective = started === null ? policy : null;
        this.#db.run("INSERT INTO lead_policy_snapshots (lane, card_id, policy) VALUES (?, ?, ?)", [
          lane,
          card,
          effective,
        ]);
        return effective;
      })
      .immediate();
  }

  /** The card's spec reviews, in round order. */
  specReviewsForCard(card: string): SpecReviewRow[] {
    return this.#db
      .query("SELECT * FROM spec_reviews WHERE card_id = $card ORDER BY round")
      .all({ card })
      .map((r) => SpecReviewRow.parse(r));
  }

  startSpecEvidenceAttempt(
    scope: Omit<SpecEvidenceAttempt, "id" | "review_round">,
  ): SpecEvidenceAttempt {
    const row = this.#db
      .query(
        `INSERT INTO spec_evidence_attempts (card, project, environment, binding, draft_sha256)
         VALUES ($card, $project, $environment, $binding, $draft_sha256) RETURNING *`,
      )
      .get(scope);
    return SpecEvidenceAttempt.parse(row);
  }

  latestSpecEvidenceAttempt(card: string): SpecEvidenceAttempt | null {
    const row = this.#db
      .query("SELECT * FROM spec_evidence_attempts WHERE card = $card ORDER BY id DESC LIMIT 1")
      .get({ card });
    return row === null ? null : SpecEvidenceAttempt.parse(row);
  }

  evidenceAttemptForRound(card: string, round: number): SpecEvidenceAttempt | null {
    const row = this.#db
      .query("SELECT * FROM spec_evidence_attempts WHERE card = $card AND review_round = $round")
      .get({ card, round });
    return row === null ? null : SpecEvidenceAttempt.parse(row);
  }

  isEvidenceSpecRound(card: string, round: number): boolean {
    return this.evidenceAttemptForRound(card, round) !== null;
  }

  /** Used in the transaction that also stores the verdict. */
  linkSpecEvidenceReview(id: number, round: number): void {
    const write = this.#db
      .query(
        "UPDATE spec_evidence_attempts SET review_round = $round WHERE id = $id AND review_round IS NULL",
      )
      .run({ id, round });
    if (write.changes !== 1) throw new Error("could not link the spec evidence review");
  }

  /** The spec-round cap the owner set for this card, or null when it has none. */
  cardSpecRounds(card: string): number | null {
    const row = this.#db
      .query("SELECT rounds FROM card_spec_rounds WHERE card_id = $card")
      .get({ card });
    return row === null ? null : z.looseObject({ rounds: z.number() }).parse(row).rounds;
  }

  /** Sets the spec-round cap of one card. */
  setCardSpecRounds(card: string, rounds: number): void {
    this.#db
      .query(
        "INSERT INTO card_spec_rounds (card_id, rounds) VALUES ($card, $rounds) ON CONFLICT (card_id) DO UPDATE SET rounds = excluded.rounds",
      )
      .run({ card, rounds });
  }

  /** True when a filed follow-up has this card as its `filed_card`. */
  isFiledFollowupCard(card: string): boolean {
    return (
      this.#db
        .query("SELECT 1 AS x FROM followups WHERE status = 'filed' AND filed_card = $card LIMIT 1")
        .get({ card }) !== null
    );
  }

  /** Adds one spec review row. False, and nothing written, when the card already has that round. */
  addSpecReview(
    row: Omit<
      SpecReviewRow,
      | "at"
      | "review_tool"
      | "review_model"
      | "review_model_version"
      | "review_input_tokens"
      | "review_output_tokens"
    > & { readonly call?: ReviewCall | null | undefined },
  ): boolean {
    return this.#db
      .transaction((): boolean => {
        const r = this.#db
          .query(
            `INSERT INTO spec_reviews (card_id, round, verdict, reply, draft_sha256, draft, at,
               review_tool, review_model, review_model_version, review_input_tokens,
               review_output_tokens, design_sha256, design_updated_at)
             VALUES ($card_id, $round, $verdict, $reply, $draft_sha256, $draft, $at,
               $review_tool, $review_model, $review_model_version, $review_input_tokens,
               $review_output_tokens, $design_sha256, $design_updated_at)
             ON CONFLICT (card_id, round) DO NOTHING`,
          )
          .run({
            card_id: row.card_id,
            round: row.round,
            verdict: row.verdict,
            reply: row.reply,
            draft_sha256: row.draft_sha256,
            draft: row.draft,
            at: this.#clock.now(),
            ...callValues(row.call),
            design_sha256: row.design_sha256 ?? null,
            design_updated_at: row.design_updated_at ?? null,
          });
        // The event keeps a repeated round's result even when its row is not stored.
        this.appendEvent("spec.review", {
          card: row.card_id,
          round: row.round,
          result: row.verdict,
          stored: r.changes === 1,
          writer: OUTCOME_WRITER,
        });
        return r.changes === 1;
      })
      .immediate();
  }

  /** The card's finding replies, in id order. */
  findingRepliesForCard(card: string): FindingReplyRow[] {
    return this.#db
      .query("SELECT * FROM finding_replies WHERE card_id = $card ORDER BY id")
      .all({ card })
      .map((r) => FindingReplyRow.parse(r));
  }

  /**
   * Records an Engineer's reply to one finding in one transaction. It is refused, and nothing
   * is written, when the finding is waived, is not one a reply may name, is disputed after the
   * arbiter held it, or a review row was added since the caller read `expected_row`. A carried
   * PASS row is no review and does not count. The row keeps `after_row` = `expected_row`.
   */
  recordFindingReply(raw: RecordFindingReplyInput): FindingReplyResult {
    const i = RecordFindingReplyInput.parse(raw);
    return this.#db
      .transaction((): FindingReplyResult => {
        const refuse = (why: string): FindingReplyResult => ({ kind: "refused", why });
        if (this.#allWaiversForCard(i.card).some((w) => w.finding_id === i.finding)) {
          return refuse(`finding ${i.finding} of ${i.card} is already waived`);
        }
        const { latest, files, held } = replyTargets(this.reviewVerdictsForCard(i.card));
        if (latest !== i.expected_row) {
          return refuse("a review ran since you read the findings; run the command again");
        }
        const missing = noReplyTarget(i.card, i.finding, files);
        if (missing !== null) return refuse(missing);
        if (i.kind === "disputed" && held.has(i.finding)) {
          return refuse(`the arbiter held finding ${i.finding} of ${i.card}; fix it`);
        }
        this.#db
          .query(
            `INSERT INTO finding_replies (card_id, finding_id, kind, ref, reason, after_row, at)
             VALUES ($card, $finding, $kind, $ref, $reason, $after_row, $at)`,
          )
          .run({
            card: i.card,
            finding: i.finding,
            kind: i.kind,
            ref: i.ref,
            reason: i.reason,
            after_row: latest,
            at: this.#clock.now(),
          });
        return { kind: "recorded", after_row: latest };
      })
      .immediate();
  }

  /**
   * Waives one blocking finding of the card in one transaction: the checks, the waiver row,
   * its event and, when no blocking blocker or major finding of the latest FAIL is left, a
   * PASS row for that row's key (marked as carried from its own tree, so it is no round).
   * A refusal changes nothing; any throw rolls back all of it.
   */
  waiveFinding(raw: WaiveFindingInput): WaiveResult {
    const input = WaiveFindingInput.parse(raw);
    return this.#db
      .transaction((): WaiveResult => {
        const { card, finding, session_id } = input;
        const refuse = (why: string): WaiveResult => ({ kind: "refused", why });
        const reason = input.reason.trim();
        const earlier = this.#allWaiversForCard(card);
        const barred = this.#waiveRefusal(input, reason, earlier);
        if (barred !== null) return refuse(barred);
        const at = this.#clock.now();
        // A role with a session is a TL; a call with no session is the owner, as the CLI sends it.
        const tl = input.caller_role !== null && session_id !== null;
        if (tl) {
          const barred = this.#disproofRefusal(card, finding, input);
          if (barred !== null) return refuse(barred);
        }
        this.#insertWaiver(input, reason, tl, at);
        if (tl) return { kind: "waived", passed: null };
        const counted = earlier.filter(countsTowardPass);
        const waived = new Set([...counted.map((w) => w.finding_id), finding]);
        return { kind: "waived", passed: this.#addWaivedPass(card, waived, at) };
      })
      .immediate();
  }

  /** Why the waiver is refused before any disproof is read, or null. */
  #waiveRefusal(
    input: WaiveFindingInput,
    reason: string,
    earlier: readonly FindingWaiverRow[],
  ): string | null {
    const { card, finding } = input;
    const barred = waiverRoleRefusal(input.caller_role, input.session_id);
    if (barred !== null) return barred;
    if (input.reason.length > WAIVER_REASON_MAX) {
      return `the reason is longer than ${WAIVER_REASON_MAX} characters`;
    }
    if (reason === "") return "the reason is blank";
    if (earlier.some((w) => w.finding_id === finding)) {
      return `finding ${finding} of ${card} is already waived`;
    }
    const ids = blockingIds(this.reviewVerdictsForCard(card));
    if (ids.includes(finding)) return null;
    const have = ids.length === 0 ? "it has none" : `blocking: ${ids.join(", ")}`;
    return `${card} has no blocking finding ${finding}; ${have}`;
  }

  /** Writes the waiver row and its `review.finding-waived` event; a TL's is stored pending. */
  #insertWaiver(input: WaiveFindingInput, reason: string, tl: boolean, at: number): void {
    const { card, finding, session_id, evidence, check_cmd, check_output } = input;
    const by = input.caller_role ?? "owner";
    this.#db
      .query(
        `INSERT INTO finding_waivers (card_id, finding_id, reason, by, session_id, at,
          evidence, check_cmd, check_output, recheck)
         VALUES ($card, $finding, $reason, $by, $session_id, $at,
          $evidence, $check_cmd, $check_output, $recheck)`,
      )
      .run({
        card,
        finding,
        reason,
        by,
        session_id,
        at,
        evidence: tl ? (evidence ?? null) : null,
        check_cmd: tl ? (check_cmd ?? null) : null,
        check_output: tl ? (check_output ?? null) : null,
        recheck: tl ? "pending" : null,
      });
    this.appendEvent("review.finding-waived", {
      card,
      finding,
      reason,
      by,
      outcome: "waived",
      ...(tl && evidence !== undefined ? { evidence, recheck: "pending" } : {}),
      writer: OUTCOME_WRITER,
    });
  }

  /** Why a TL waiver has no valid disproof, or null. Reads only; the caller holds the lock. */
  #disproofRefusal(card: string, finding: string, input: WaiveFindingInput): string | null {
    const { evidence, check_cmd, check_output, check_exit } = input;
    if (evidence === undefined || check_cmd === undefined) {
      return "a TL waiver needs evidence and check_cmd";
    }
    const replies = this.findingRepliesForCard(card);
    if (!replies.some((r) => r.finding_id === finding && r.kind === "disputed")) {
      return "no disputed reply";
    }
    const listed = this.reviewVerdictsForCard(card).filter(
      (r) => r.carried_from_tree === null && waivableOf(r).some((f) => f.id === finding),
    );
    if (listed.length < 2) return "listed in fewer than 2 rounds";
    const quoted = evidenceQuote(evidence);
    if (quoted === null) return "evidence is malformed";
    if (check_exit !== 0 || check_output === undefined) return "the check failed";
    if (check_output.includes(quoted)) return "evidence does not disprove";
    return null;
  }

  /**
   * Settles a pending TL waiver once: `kept` makes it count and may add the waived PASS row,
   * else it is removed. Refused when the waiver is not pending. One event per change.
   */
  recheckWaiver(card: string, finding: string, kept: boolean): RecheckResult {
    return this.#db
      .transaction((): RecheckResult => {
        const w = this.#allWaiversForCard(card).find((x) => x.finding_id === finding);
        if (w === undefined) return { kind: "refused", why: `${card} has no waiver of ${finding}` };
        if (w.recheck !== "pending") {
          return { kind: "refused", why: `the waiver of ${finding} is not pending` };
        }
        const at = this.#clock.now();
        this.#db
          .query(
            "UPDATE finding_waivers SET recheck = $recheck WHERE id = $id AND recheck = 'pending'",
          )
          .run({ id: w.id, recheck: kept ? "kept" : "removed" });
        this.appendEvent("review.waiver-rechecked", {
          card,
          finding,
          kept,
          writer: OUTCOME_WRITER,
        });
        if (!kept) return { kind: "rechecked", passed: null };
        const waived = new Set(this.findingWaiversForCard(card).map((x) => x.finding_id));
        return { kind: "rechecked", passed: this.#addWaivedPass(card, waived, at) };
      })
      .immediate();
  }

  /**
   * Adds the waived PASS row when the card's latest row is a FAIL and `waived` covers every
   * blocking blocker and major finding in it. Returns its key, or null when none was added.
   */
  #addWaivedPass(
    card: string,
    waived: ReadonlySet<string>,
    at: number,
  ): { base_commit: string; head_tree: string } | null {
    const latest = this.latestReviewVerdictForCard(card);
    if (latest === null || latest.verdict !== "FAIL") return null;
    const stored = waivableOf(latest);
    const holds = (f: (typeof stored)[number]) =>
      f.disposition === "blocking" && (f.severity === "blocker" || f.severity === "major");
    if (stored.some((f) => holds(f) && !waived.has(f.id))) return null;
    const findings = JSON.stringify(
      stored.map((f) => (holds(f) ? { ...f, disposition: "waived" } : f)),
    );
    this.#db
      .query(
        `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings,
          at, rebase_review, carried_from_tree, carried_from_id)
         VALUES ($card, $base, $tree, $round, 'PASS', $findings, $at, 0, $tree, $from_id)`,
      )
      .run({
        from_id: latest.id,
        card,
        base: latest.base_commit,
        tree: latest.head_tree,
        round: latest.round,
        findings,
        at,
      });
    this.appendEvent("review.verdict", {
      card,
      round: latest.round,
      result: "PASS",
      head: latest.head_tree,
      writer: OUTCOME_WRITER,
    });
    const passed = { base_commit: latest.base_commit, head_tree: latest.head_tree };
    this.appendEvent("review.waived-pass", { card, ...passed });
    return passed;
  }

  /**
   * Carries a PASS over a rebase that left the card's patch unchanged. Only when the
   * latest verdict for the old key is a PASS; then the new key gets a PASS row marked
   * with the old tree. Returns whether a row was added.
   */
  carryReview(
    card: string,
    from: { readonly base: string; readonly tree: string },
    to: { readonly base: string; readonly tree: string },
  ): boolean {
    const old = this.latestReviewVerdict(card, from.base, from.tree);
    if (old === null || old.verdict !== "PASS") return false;
    this.#db
      .transaction(() => {
        this.#db
          .query(
            `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at,
              rebase_review, carried_from_tree, carried_from_id)
             VALUES ($card, $base, $tree, $round, 'PASS', $findings, $at, 0, $from, $from_id)`,
          )
          .run({
            card,
            base: to.base,
            tree: to.tree,
            round: old.round,
            findings: old.findings,
            at: this.#clock.now(),
            from: from.tree,
            from_id: old.id,
          });
        this.appendEvent("review.verdict", {
          card,
          round: old.round,
          result: "PASS",
          head: to.tree,
          carried: true,
          writer: OUTCOME_WRITER,
        });
      })
      .immediate();
    return true;
  }

  /**
   * Records that `devd ship` rebased the card: later reviews use the rebase-review
   * budget. Only the first rebase is stamped; nothing else in the budget changes.
   */
  markRebased(card: string): void {
    this.#db
      .query(
        `INSERT INTO review_budgets (card_id, rebased_at) VALUES ($card, $at)
         ON CONFLICT (card_id) DO UPDATE SET rebased_at = COALESCE(rebased_at, excluded.rebased_at)`,
      )
      .run({ card, at: this.#clock.now() });
  }

  /** Counts one project's events of a kind at or after the supplied time. */
  countProjectEventsSince(kind: string, project: string, since: number): number {
    const row = this.#db
      .query(`SELECT COUNT(*) AS n FROM events
      WHERE kind = $kind AND json_extract(data, '$.project') = $project AND at >= $since`)
      .get({ kind: EventKind.parse(kind), project, since });
    return z.strictObject({ n: z.number().int().nonnegative() }).parse(row).n;
  }

  /** One recent reservation with neither an end nor a failed launch, read fresh each call. */
  openPmvRerun(since: number): EventRow | null {
    const row = this.#db
      .query(`
      SELECT r.id, r.at, r.kind, r.data FROM events r
      WHERE r.kind = 'tick.pmv-rerun' AND r.at >= $since
        AND NOT EXISTS (
          SELECT 1 FROM events e WHERE e.kind = 'pmv.attempt-end'
            AND json_extract(e.data, '$.attempt') IS json_extract(r.data, '$.attempt')
            AND json_type(e.data, '$.attempt') IS json_type(r.data, '$.attempt'))
        AND NOT EXISTS (
          SELECT 1 FROM events l WHERE l.kind = 'tick.pmv-rerun-launch'
            AND json_extract(l.data, '$.attempt') IS json_extract(r.data, '$.attempt')
            AND json_type(l.data, '$.attempt') IS json_type(r.data, '$.attempt')
            AND json_type(l.data, '$.launched') = 'false')
      ORDER BY r.id DESC LIMIT 1
    `)
      .get({ since });
    return this.#eventRow("openPmvRerun", row);
  }

  /** True while a tick rerun of this card and full commit, reserved under `openMs` ago, has neither an end nor a failed launch. */
  pmvRerunOpen(card: string, commit: string, openMs: number): boolean {
    const row = this.#db
      .query(`
      SELECT 1 AS open FROM events r
      WHERE r.kind = 'tick.pmv-rerun' AND r.at > $since
        AND json_extract(r.data, '$.card') = $card AND json_extract(r.data, '$.commit') = $commit
        AND r.id > $floor
        AND NOT EXISTS (
          SELECT 1 FROM events e WHERE e.kind = 'pmv.attempt-end'
            AND json_extract(e.data, '$.attempt') IS json_extract(r.data, '$.attempt')
            AND json_type(e.data, '$.attempt') IS json_type(r.data, '$.attempt'))
        AND NOT EXISTS (
          SELECT 1 FROM events l WHERE l.kind = 'tick.pmv-rerun-launch'
            AND json_extract(l.data, '$.attempt') IS json_extract(r.data, '$.attempt')
            AND json_type(l.data, '$.attempt') IS json_type(r.data, '$.attempt')
            AND json_type(l.data, '$.launched') = 'false')
      LIMIT 1
    `)
      .get({ card, commit, since: this.#clock.now() - openMs, floor: this.landingFloor(card) });
    return row !== null;
  }

  /** Reruns that can still need a TL notification; final delivery is checked by the caller. */
  pmvRerunsNeedingTell(project: string): EventRow[] {
    // The newest end and the told marks are read once for all attempts, not once for each rerun.
    const rows = this.#db
      .query(`
      WITH ends AS (
        SELECT json_extract(data, '$.attempt') AS attempt, json_type(data, '$.attempt') AS type,
          MAX(id) AS id
        FROM events WHERE kind = 'pmv.attempt-end' GROUP BY 1, 2),
      told AS (
        SELECT DISTINCT json_extract(data, '$.attempt') AS attempt, json_type(data, '$.attempt') AS type
        FROM events WHERE kind = 'tick.pmv-rerun-told')
      SELECT r.id, r.at, r.kind, r.data FROM events r
      LEFT JOIN ends ON ends.attempt IS json_extract(r.data, '$.attempt')
        AND ends.type IS json_type(r.data, '$.attempt')
      LEFT JOIN events e ON e.id = ends.id
      WHERE r.kind = 'tick.pmv-rerun' AND json_extract(r.data, '$.project') = $project
        AND NOT EXISTS (
          SELECT 1 FROM told WHERE told.attempt IS json_extract(r.data, '$.attempt')
            AND told.type IS json_type(r.data, '$.attempt'))
        AND (e.id IS NULL OR NOT (
          COALESCE((json_type(e.data, '$.exit') IN ('integer', 'real') AND json_extract(e.data, '$.exit') = 0), 0)
          OR COALESCE(json_type(e.data, '$.told') = 'true', 0)))
      ORDER BY r.id
    `)
      .all({ project });
    return this.#eventRows("pmvRerunsNeedingTell", rows);
  }

  listEvents(): EventRow[] {
    const rows = this.#db.query("SELECT id, at, kind, data FROM events ORDER BY id").all();
    return this.#eventRows("listEvents", rows);
  }

  /** Counts the rows a read fetched under `method`, then parses them. */
  #eventRows(method: string, rows: unknown[]): EventRow[] {
    countEventRows(method, rows.length);
    return parseEventRows(rows);
  }

  /** `#eventRows` for a read of at most one row. */
  #eventRow(method: string, row: unknown): EventRow | null {
    if (row === null) return null;
    countEventRows(method, 1);
    return parseEventRow(row);
  }

  /** Runs `fn` in a read transaction, or in the one already open. */
  #reading<T>(fn: () => T): T {
    return this.#db.inTransaction ? fn() : this.#db.transaction(fn)(); // read-only
  }

  /**
   * Up to `limit` events of one kind that SQL matches with `where`, by id in `order`, with an
   * id below `below` (newest first) or above `above` (oldest first). Code still checks each.
   */
  #candidates(
    method: string,
    kind: string,
    sql: MatchSql,
    order: "oldest" | "newest",
    range: IdRange,
    limit: number,
  ): EventRow[] {
    const edges = [range.below, range.above].filter((n) => n !== undefined);
    const rows = this.#db
      .query(eventCandidateSql(sql.where, order, range, limit))
      .all(kind, ...sql.values, ...edges);
    return this.#eventRows(method, rows);
  }

  /** The events of `kinds` that `match` holds for, oldest first, read through the whole kinds. */
  #filtered(method: string, kinds: readonly string[], match: EventMatch): EventRow[] {
    return this.#ofKind(method, kinds, {}).filter((e) => eventMatches(e, match));
  }

  /** The oldest or newest event of `kinds` whose data matches `match`, by method name. */
  #where(
    method: string,
    kinds: string | readonly string[],
    match: EventMatch,
    which: "oldest" | "newest",
  ): EventRow | null {
    const wanted = kindList(kinds);
    const sql = matchSql(match);
    if (sql === null) {
      const all = this.#filtered(method, wanted, match);
      return (which === "oldest" ? all[0] : all.at(-1)) ?? null;
    }
    return this.#reading(() => {
      let best: EventRow | null = null;
      for (const kind of wanted) {
        const e = this.#firstOfKind(method, kind, sql, match, which);
        if (e === null || best === null) best ??= e;
        else if (which === "oldest" ? e.id < best.id : e.id > best.id) best = e;
      }
      return best;
    });
  }

  /** The oldest or newest event of one kind that `match` holds for, one candidate at a time. */
  #firstOfKind(
    method: string,
    kind: string,
    sql: MatchSql,
    match: EventMatch,
    which: "oldest" | "newest",
  ): EventRow | null {
    let from: number | null = null;
    for (;;) {
      const range = from === null ? {} : which === "newest" ? { below: from } : { above: from };
      const [e] = this.#candidates(method, kind, sql, which, range, 1);
      if (e === undefined) return null;
      if (eventMatches(e, match)) return e;
      from = e.id;
    }
  }

  /**
   * The oldest or newest event of `kinds` whose data fields equal `match`, or null: the same
   * row as `eventsOfKind(kinds).filter(match)` gives first or last. An index finds the
   * candidates of the value, so the work does not grow with the history of the kind. Only the
   * candidates are parsed: a stored row that is not a valid event fails this read when it is a
   * candidate, as it fails the whole-kind read, and is not read otherwise.
   */
  eventWhere(
    kinds: string | readonly string[],
    match: EventMatch,
    which: "oldest" | "newest",
  ): EventRow | null {
    return this.#where("eventWhere", kinds, match, which);
  }

  /** Whether an event of `kinds` has data fields equal to `match`. */
  eventExists(kinds: string | readonly string[], match: EventMatch): boolean {
    return this.#where("eventExists", kinds, match, "newest") !== null;
  }

  /**
   * Visits the events of `kinds` whose data fields equal `match`, newest first, until `visit`
   * returns false. It reads pages of `pageSize` rows (50 by default), each in its own read
   * transaction (or in the one already open), and `visit` runs between pages with no statement
   * open. Rows committed after the walk starts are not visited, nor rows with an id at or below
   * `after`. A caller that stops after a few rows sets a small page so it reads no more.
   */
  eachEventNewestFirst(
    kinds: string | readonly string[],
    match: EventMatch,
    visit: (e: EventRow) => boolean | undefined,
    after = 0,
    pageSize = EVENT_PAGE,
  ): void {
    const method = "eachEventNewestFirst";
    const wanted = kindList(kinds);
    const sql = matchSql(match);
    if (sql === null) {
      this.#filtered(method, wanted, match)
        .filter((e) => e.id > after)
        .reverse()
        .every((e) => visit(e) !== false);
      return;
    }
    const above = after > 0 ? { above: after } : {};
    let below: number | null = this.#maxEventId() + 1;
    while (below !== null) {
      const page = this.#page(method, wanted, sql, { below, ...above }, pageSize);
      if (!page.every((e) => !eventMatches(e, match) || visit(e) !== false)) return;
      below = page.length < pageSize ? null : (page.at(-1)?.id ?? null);
    }
  }

  /** One page of a newest-first walk: the newest `size` candidates of `kinds` in `range`. */
  #page(
    method: string,
    kinds: readonly string[],
    sql: MatchSql,
    range: IdRange,
    size: number,
  ): EventRow[] {
    return this.#reading(() => {
      const rows = kinds.flatMap((k) => this.#candidates(method, k, sql, "newest", range, size));
      return rows.sort((a, b) => b.id - a.id).slice(0, size);
    });
  }

  /** The highest event id, 0 when there is none. */
  #maxEventId(): number {
    const row = this.#db.query(MAX_EVENT_ID_SQL).get();
    return z.strictObject({ id: z.number() }).parse(row).id;
  }

  /**
   * The newest `tick.not-started` event of the project for each given card, by card id. One
   * query: the kind test comes first, and a card with no event is missing from the map.
   */
  latestNotStarted(
    project: string,
    cards: readonly string[],
  ): Map<
    string,
    {
      readonly reason: string;
      readonly at: number;
      readonly head?: string;
      readonly ref?: string;
      readonly condition?: string;
    }
  > {
    const found = new Map<
      string,
      {
        readonly reason: string;
        readonly at: number;
        readonly head?: string;
        readonly ref?: string;
        readonly condition?: string;
      }
    >();
    if (cards.length === 0) return found;
    const rows = this.#db
      .query(
        `SELECT at, data FROM events WHERE id IN (
           SELECT max(id) FROM events
           WHERE kind = 'tick.not-started' AND json_extract(data, '$.project') = $project
             AND json_extract(data, '$.card') IN (SELECT value FROM json_each($cards))
           GROUP BY json_extract(data, '$.card'))`,
      )
      .all({ project, cards: JSON.stringify(cards) });
    const Row = z.object({ at: z.number(), data: z.string() });
    const Data = z.object({
      card: z.string(),
      reason: z.string(),
      head: z.string().optional(),
      ref: z.string().optional(),
      condition: z.string().optional(),
    });
    for (const row of z.array(Row).parse(rows)) {
      const data = Data.parse(JSON.parse(row.data));
      found.set(data.card, {
        reason: data.reason,
        at: row.at,
        ...(data.head === undefined ? {} : { head: data.head }),
        ...(data.ref === undefined ? {} : { ref: data.ref }),
        ...(data.condition === undefined ? {} : { condition: data.condition }),
      });
    }
    return found;
  }

  /**
   * The events of the given kinds, oldest first. A leading bound keeps only the events with an
   * id above `after` and a time at or after `since`: the query itself drops the older rows.
   */
  eventsOfKind(bound: EventBound, ...kinds: string[]): EventRow[];
  eventsOfKind(...kinds: string[]): EventRow[];
  eventsOfKind(...args: (string | EventBound)[]): EventRow[] {
    const first = args[0];
    const bound = typeof first === "object" ? first : {};
    const kinds = args.filter((a): a is string => typeof a === "string");
    const method = bound.since === undefined ? "eventsOfKind" : "eventsOfKindSince";
    const memo = this.#passReads;
    if (memo === null) return this.#ofKind(method, kinds, bound);
    const key = JSON.stringify([bound, kinds]);
    const kept = memo.kinds.get(key);
    if (kept !== undefined) return [...kept.rows];
    const rows = this.#ofKind(method, kinds, bound);
    memo.kinds.set(key, { kinds, rows });
    return [...rows];
  }

  /**
   * The answer of `read`, a function that only reads the store. Inside a pass it is kept while
   * neither this connection nor another one wrote to the database: `total_changes` moves with
   * a write of this connection, `data_version` with a commit of another. Inside a transaction,
   * and outside a pass, `read` runs each time. `read` goes through the reads of the store, so
   * the answer equals a direct call at this moment. The caller copies what it hands out.
   */
  keptUntilWrite<T>(key: KeptKey<T>, read: () => T): T {
    const count = KEPT_READS.get(key.name) ?? { calls: 0, runs: 0 };
    KEPT_READS.set(key.name, count);
    count.calls += 1;
    const memo = this.#passReads;
    if (memo === null || this.#db.inTransaction) {
      count.runs += 1;
      return read();
    }
    const changes = z
      .object({ c: z.number() })
      .parse(this.#raw.query("SELECT total_changes() AS c").get()).c;
    const version = this.#dataVersion();
    const kept = key.slots.get(memo);
    if (kept !== undefined && kept.changes === changes && kept.version === version)
      return kept.value;
    count.runs += 1;
    const value = read();
    // `read` only reads: the counters are the same after it unless a write came in between.
    key.slots.set(memo, { changes, version, value });
    return value;
  }

  /**
   * Starts remembering the answers of `hasCardDone` and `eventsOfKind` until `endPassReads`.
   * A tick pass asks the same thing of a large log many times; an event written in the pass
   * drops the answers that it could change, so a later read still sees it.
   */
  beginPassReads(): void {
    this.#passReads = new PassReads();
    this.#raw.run("DELETE FROM temp.pass_touched_sessions");
    this.#raw.run("DELETE FROM temp.pass_touched_blockers");
    this.#raw.run("UPDATE temp.pass_reads_on SET on_ = 1");
  }

  /** Stops remembering reads and forgets what was remembered. */
  endPassReads(): void {
    this.#passReads = null;
    this.#raw.run("UPDATE temp.pass_reads_on SET on_ = 0");
    this.#raw.run("DELETE FROM temp.pass_touched_sessions");
    this.#raw.run("DELETE FROM temp.pass_touched_blockers");
  }

  /** The ids that writes touched after `mark`, and the mark that follows them. */
  #touched<T extends string | number>(
    table: "sessions" | "blockers",
    mark: number,
  ): { ids: T[]; mark: number } {
    const rows = this.#raw
      .query<{ r: number; id: T }, [number]>(
        `SELECT rowid AS r, id FROM temp.pass_touched_${table} WHERE rowid > ?`,
      )
      .all(mark);
    return {
      ids: [...new Set(rows.map((r) => r.id))],
      mark: Math.max(mark, ...rows.map((r) => r.r)),
    };
  }

  /** The mark after every write so far: a whole read already holds them. */
  #touchedNow(table: "sessions" | "blockers"): number {
    return (
      this.#raw
        .query<{ r: number | null }, []>(`SELECT MAX(rowid) AS r FROM temp.pass_touched_${table}`)
        .get()?.r ?? 0
    );
  }

  #ofKind(method: string, kinds: readonly string[], bound: EventBound): EventRow[] {
    const wanted = kinds.map((k) => EventKind.parse(k));
    const after = bound.after === undefined ? [] : [bound.after];
    const since = bound.since === undefined ? [] : [bound.since];
    const rows = this.#db
      .query(eventsOfKindSql(wanted.length, after.length > 0, since.length > 0))
      .all(...wanted, ...after, ...since);
    return this.#eventRows(method, rows);
  }

  /**
   * The events of `kind` whose `data.key` is `key`, oldest first. The key index finds them, so
   * the work does not grow with the history of the kind.
   */
  eventsWithKey(kind: string, key: string): EventRow[] {
    // SQLite replaces an unpaired surrogate when it decodes JSON text, so such a key cannot be
    // matched in SQL. It is read through the whole kind instead. The final filter drops a row
    // that SQL matched only after that replacement.
    if (!key.isWellFormed()) return this.eventsOfKind(kind).filter((e) => e.data.key === key);
    const rows = this.#db.query(EVENTS_WITH_KEY_SQL).all({ kind: EventKind.parse(kind), key });
    return this.#eventRows("eventsWithKey", rows).filter((e) => e.data.key === key);
  }

  /**
   * True when a `tick.act` event with an id above `after` holds `key` and `action`. The
   * key index finds the few events of the key, so the work does not grow with the history.
   */
  hasTickActAfter(after: number, key: string, action: string): boolean {
    return this.#db.query(TICK_ACT_AFTER_SQL).get({ after, key, action }) !== null;
  }

  /** The newest act of one key, or null. Reads only rows of the key. */
  latestTlWakeAct(key: string): EventRow | null {
    return this.#eventRow("latestTlWakeAct", this.#db.query(LATEST_TL_WAKE_ACT_SQL).get({ key }));
  }

  /** The newest park or unpark event of the card in the project, or null. Reads only rows of the card. */
  latestParkEvent(card: string, project: string): EventRow | null {
    const row = this.#db.query(LATEST_PARK_EVENT_SQL).get({ card, project });
    return this.#eventRow("latestParkEvent", row);
  }

  /** The `owner_need.added`, `.met` and `.closed` events that name the card, oldest first. */
  ownerNeedEventsOfCard(card: string): EventRow[] {
    return this.#eventRows(
      "ownerNeedEventsOfCard",
      this.#db.query(OWNER_NEED_EVENTS_OF_CARD_SQL).all({ card }),
    ).filter((e) => e.data.card === card);
  }

  /** Whether a `tlwake.failed` event of the key has an id above `after`. */
  tlWakeFailedAfter(key: string, after: number): boolean {
    return this.#db.query(TL_WAKE_FAILED_AFTER_SQL).get({ key, after }) !== null;
  }

  /**
   * Whether a ready card of the project was taken after `after`: an Engineer session that
   * started later and is the first Engineer session of its card. A restart of a card is not one.
   */
  readyCardTakenAfter(project: string, after: number): boolean {
    return (
      this.#db
        .query(
          `SELECT 1 FROM sessions s WHERE s.role = 'engineer' AND s.project = $project
             AND s.card_id IS NOT NULL AND s.started_at > $after
             AND NOT EXISTS (SELECT 1 FROM sessions o WHERE o.role = 'engineer'
               AND o.project = s.project AND o.card_id = s.card_id
               AND (o.started_at < s.started_at
                 OR (o.started_at = s.started_at AND o.rowid < s.rowid)))
           LIMIT 1`,
        )
        .get({ project, after }) !== null
    );
  }

  /**
   * The latest exit time of each session of `sessions` that has an exit, in one query. The list
   * is one batch: its length is the row limit.
   */
  latestExitTimes(sessions: readonly string[]): Map<string, number> {
    const rows = z
      .array(z.object({ session: z.string(), at: z.number().nullable() }))
      .parse(
        this.#db
          .query(LATEST_EXIT_TIMES_SQL)
          .all({ ids: JSON.stringify(sessions), limit: sessions.length }),
      );
    const times = new Map<string, number>();
    for (const r of rows) if (r.at !== null) times.set(r.session, r.at);
    return times;
  }

  /** The id of the newest exit of a session, or null when it has none. */
  latestExitOf(session: string): { id: number } | null {
    const row = this.#db.query(LATEST_EXIT_OF_SQL).get({ session });
    return row === null ? null : z.object({ id: z.number() }).parse(row);
  }

  /**
   * The newest tick act (by stored time) whose key starts with `prefix`, or null. The range on
   * the key lets the key index find the rows.
   */
  latestTickActWithPrefix(prefix: string): EventRow | null {
    if (prefix === "") return null;
    const upper =
      prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    const row = this.#db
      .query(`SELECT id, at, kind, data FROM events
      WHERE kind = 'tick.act' AND json_valid(data) AND json_type(data, '$.key') = 'text'
        AND json_extract(data, '$.key') >= $prefix AND json_extract(data, '$.key') < $upper
      ORDER BY at DESC, id DESC LIMIT 1`)
      .get({ prefix, upper });
    const found = this.#eventRow("latestTickActWithPrefix", row);
    return found !== null && String(found.data.key).startsWith(prefix) ? found : null;
  }

  /** Whether this tick action key has already been recorded. */
  hasTickAct(key: string): boolean {
    return (
      this.#db
        .query(`SELECT 1 FROM events
      WHERE kind = 'tick.act' AND json_valid(data) AND json_extract(data, '$.key') = $key LIMIT 1`)
        .get({ key }) !== null
    );
  }

  /** Refresh the decision lookup and its event checkpoint inside the caller's transaction. */
  specDecisionKeys(): Set<string> {
    const cursor = z
      .strictObject({ id: z.number() })
      .parse(this.#db.query("SELECT id FROM spec_decision_cursor").get()).id;
    const end = z
      .strictObject({ id: z.number() })
      .parse(this.#db.query("SELECT COALESCE(MAX(id), 0) AS id FROM events").get()).id;
    this.#db
      .query(`INSERT OR IGNORE INTO spec_decision_lookup (card, notice)
      SELECT json_extract(data, '$.card'), json_extract(data, '$.notice') FROM events
      WHERE kind = 'spec.decision' AND json_valid(data) AND id > $cursor AND id <= $end
        AND json_type(data, '$.card') = 'text' AND json_type(data, '$.notice') IN ('integer', 'real')
        AND json_extract(data, '$.notice') = CAST(json_extract(data, '$.notice') AS INTEGER)`)
      .run({ cursor, end });
    this.#db.query("UPDATE spec_decision_cursor SET id = $end").run({ end });
    const rows = z
      .array(z.strictObject({ card: z.string(), notice: z.number() }))
      .parse(this.#db.query("SELECT card, notice FROM spec_decision_lookup").all());
    return new Set(rows.map((row) => JSON.stringify([row.card, row.notice])));
  }

  /** The newest event of the given kinds, or null when there is none. */
  newestEventOfKind(...kinds: string[]): EventRow | null {
    const wanted = kinds.map((k) => EventKind.parse(k));
    const marks = wanted.map(() => "?").join(", ");
    const row = this.#db
      .query(
        `SELECT id, at, kind, data FROM events WHERE kind IN (${marks}) ORDER BY id DESC LIMIT 1`,
      )
      .get(...wanted);
    return this.#eventRow("newestEventOfKind", row);
  }

  /**
   * The events of one kind, oldest first, with `data` as stored text. Unlike `eventsOfKind`
   * it does not parse the data, so a row with bad data does not fail the whole read.
   */
  rawEventsOfKind(kind: string): { id: number; at: number; data: string }[] {
    const rows = this.#db
      .query("SELECT id, at, data FROM events WHERE kind = $kind ORDER BY id")
      .all({ kind: EventKind.parse(kind) });
    return z
      .array(z.strictObject({ id: z.number(), at: z.number(), data: z.string() }))
      .parse(rows);
  }

  /**
   * True when a `kind` event of `card` (and of `commit`, when given) is newer than `since`.
   * The `events_by_card` index finds the events of the one card, so the work does not grow
   * with the history of other cards, and the first match ends the search.
   */
  hasRecentCardEvent(kind: string, card: string, commit: string | null, since: number): boolean {
    return this.recentCardEventRows(kind, card, commit, since).length > 0;
  }

  /** The rows `hasRecentCardEvent` gets from its one query: the id of the newest match, at most 1. */
  recentCardEventRows(kind: string, card: string, commit: string | null, since: number): number[] {
    const rows = this.#db
      .query(RECENT_CARD_EVENT_SQL)
      .all({ kind: EventKind.parse(kind), card, commit, since });
    return z
      .array(z.strictObject({ id: z.number() }))
      .parse(rows)
      .map((r) => r.id);
  }

  /** The events whose data has `card` equal to `card`, oldest first. */
  cardEvents(card: string): EventRow[] {
    const rows = this.#db
      .query(
        `SELECT id, at, kind, data FROM events WHERE json_valid(data) AND json_extract(data, '$.card') = $card
         ORDER BY id`,
      )
      .all({ card });
    return this.#eventRows("cardEvents", rows);
  }
  /** The card's events of the given kinds, oldest first: `cardEvents` without the other kinds. */
  cardEventsOfKind(card: string, ...kinds: string[]): EventRow[] {
    const wanted = kinds.map((k) => EventKind.parse(k));
    countStoreQuery("cardEventsOfKind", this.#directRead());
    const rows = this.#db
      .query(CARD_EVENTS_OF_KIND_SQL)
      .all({ card, kinds: JSON.stringify(wanted) });
    return this.#eventRows("cardEventsOfKind", rows);
  }

  /**
   * The session's current attempt: the id of its latest `session.resume` event, or 0 for
   * the attempt that began at its start. A resume always makes a new, higher number.
   */
  sessionAttempt(sessionId: string): number {
    const row = this.#db
      .query(
        `SELECT COALESCE(MAX(id), 0) AS attempt FROM events
         WHERE kind = 'session.resume' AND json_extract(data, '$.session') = $id`,
      )
      .get({ id: sessionId });
    return z.strictObject({ attempt: z.number().int().nonnegative() }).parse(row).attempt;
  }

  /** The events whose data has `session` equal to `sessionId`, oldest first. */
  sessionEvents(sessionId: string): EventRow[] {
    const rows = this.#db
      .query(
        `SELECT id, at, kind, data FROM events WHERE json_valid(data) AND json_extract(data, '$.session') = $id
         ORDER BY id`,
      )
      .all({ id: sessionId });
    return this.#eventRows("sessionEvents", rows);
  }

  /** The number of events of `kind` whose data has `card` equal to `cardId`. */
  countCardEvents(kind: string, cardId: CardId): number {
    const row = this.#db
      .query(
        "SELECT COUNT(*) AS n FROM events WHERE kind = $kind AND json_extract(data, '$.card') = $card",
      )
      .get({ kind: EventKind.parse(kind), card: CardId.parse(cardId) });
    return z.strictObject({ n: z.number().int().nonnegative() }).parse(row).n;
  }

  /**
   * Per card, the `card.blocked` events, the `session.resume` events of the card's sessions
   * (a session resumed three times counts three) and the owner prompts typed into the card's
   * sessions, counting only events at or after `since`. One grouped query for each count,
   * whatever the number of cards. A card with no such event has no entry.
   */
  countStopsByCard(since?: number): Map<string, CardStops> {
    const at = since ?? Number.MIN_SAFE_INTEGER;
    const out = new Map<string, CardStops>();
    const add = (card: string, key: keyof CardStops, n: number) => {
      const c = out.get(card) ?? { blocks: 0, resumes: 0, owner_prompts: 0 };
      c[key] = n;
      out.set(card, c);
    };
    const Row = z.strictObject({ card: z.string(), n: z.number().int().nonnegative() });
    const blocks = this.#db
      .query(
        `SELECT json_extract(data, '$.card') AS card, COUNT(*) AS n FROM events
         WHERE kind = 'card.blocked' AND at >= $since AND json_extract(data, '$.card') IS NOT NULL
         GROUP BY card`,
      )
      .all({ since: at });
    for (const r of blocks) {
      const row = Row.parse(r);
      add(row.card, "blocks", row.n);
    }
    const bySession = (kind: string, key: keyof CardStops) => {
      const rows = this.#db
        .query(
          `SELECT s.card_id AS card, COUNT(*) AS n FROM events e
           JOIN sessions s ON s.session_id = json_extract(e.data, '$.session')
           WHERE e.kind = $kind AND e.at >= $since AND s.card_id IS NOT NULL
           GROUP BY s.card_id`,
        )
        .all({ kind, since: at });
      for (const r of rows) {
        const row = Row.parse(r);
        add(row.card, key, row.n);
      }
    };
    bySession("session.resume", "resumes");
    bySession("owner_prompt", "owner_prompts");
    return out;
  }

  /** Owner prompts typed into TL and EM sessions, which belong to no card; only events at or after `since`. */
  countTlEmOwnerPrompts(since?: number): number {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM events
         WHERE kind = 'owner_prompt' AND json_extract(data, '$.role') IN ('tl', 'em')
           AND at >= $since`,
      )
      .get({ since: since ?? Number.MIN_SAFE_INTEGER });
    return z.strictObject({ n: z.number().int().nonnegative() }).parse(row).n;
  }

  /** The asks to the owner sent from an Engineer session of the card (`eng:<card>`). */
  countCardOwnerAsks(cardId: CardId): number {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM messages
         WHERE type = 'ask' AND to_addr = 'owner' AND from_addr = $from`,
      )
      .get({ from: `eng:${CardId.parse(cardId)}` });
    return z.strictObject({ n: z.number().int().nonnegative() }).parse(row).n;
  }

  /**
   * Inserts a verification, or replaces the one with the same card, base, tree, stage and
   * repo. A one-repo card uses the repo key ''.
   */
  putVerification(row: VerificationRow, stage: VerifyStage = "full", repoKey = ""): void {
    const r = VerificationRow.parse(row);
    this.#db
      .query(
        `INSERT OR REPLACE INTO verifications (card_id, base_commit, tree_id, stage, legacy, passed,
          verified_at, result, repo_key)
         VALUES ($card_id, $base_commit, $tree_id, $stage, 0, $passed, $verified_at, $result,
          $repo_key)`,
      )
      .run({
        ...r,
        stage,
        passed: r.passed ? 1 : 0,
        result: JSON.stringify(r.result),
        repo_key: repoKey,
      });
  }

  /**
   * The verification of one stage and one repo. A row from before the stages also answers
   * `static`, but a `static` row of its own wins.
   */
  getVerification(
    cardId: CardId,
    baseCommit: string,
    treeId: string,
    stage: VerifyStage = "full",
    repoKey = "",
  ): VerificationRow | null {
    const row = this.#db
      .query(
        `SELECT card_id, base_commit, tree_id, passed, verified_at, result FROM verifications
         WHERE card_id = $card_id AND base_commit = $base_commit AND tree_id = $tree_id
           AND repo_key = $repo_key
           AND (stage = $stage OR (legacy = 1 AND $stage = 'static'))
         ORDER BY (stage = $stage) DESC LIMIT 1`,
      )
      .get({
        card_id: cardId,
        base_commit: baseCommit,
        tree_id: treeId,
        stage,
        repo_key: repoKey,
      });
    return row === null ? null : StoredVerification.parse(row);
  }

  /**
   * The card's latest verification of a stage and a repo at a base other than `baseCommit`,
   * passed or not.
   */
  latestVerificationBefore(
    cardId: CardId,
    baseCommit: string,
    stage: VerifyStage = "full",
    repoKey = "",
  ): VerificationRow | null {
    const row = this.#db
      .query(
        `SELECT card_id, base_commit, tree_id, passed, verified_at, result FROM verifications
         WHERE card_id = $card_id AND base_commit != $base_commit AND stage = $stage
           AND repo_key = $repo_key
         ORDER BY verified_at DESC, rowid DESC LIMIT 1`,
      )
      .get({ card_id: cardId, base_commit: baseCommit, stage, repo_key: repoKey });
    return row === null ? null : StoredVerification.parse(row);
  }

  /**
   * The full-stage verifications of one card under every repo key, oldest first. A verify run
   * in a card's clone may store its row under the repo's key, not under ''.
   */
  fullVerificationsOf(cardId: CardId | string): VerificationRow[] {
    const rows = this.#db
      .query(
        `SELECT card_id, base_commit, tree_id, passed, verified_at, result FROM verifications
         WHERE stage = 'full' AND card_id = $card_id
         ORDER BY verified_at, base_commit, tree_id`,
      )
      .all({ card_id: cardId });
    return z.array(StoredVerification).parse(rows);
  }

  /** The card's newest verification of any stage and repo that was stored at or before `at`, or null. */
  latestVerificationAnyStageBy(cardId: CardId | string, at: number): VerificationRow | null {
    const row = this.#db
      .query(
        `SELECT card_id, base_commit, tree_id, passed, verified_at, result FROM verifications
         WHERE card_id = $card_id AND verified_at <= $at
         ORDER BY verified_at DESC, rowid DESC LIMIT 1`,
      )
      .get({ card_id: cardId, at });
    return row === null ? null : StoredVerification.parse(row);
  }

  /** The full-stage verifications of one repo key. A one-repo card uses ''. */
  listVerifications(repoKey = ""): VerificationRow[] {
    const rows = this.#db
      .query(
        `SELECT card_id, base_commit, tree_id, passed, verified_at, result FROM verifications
         WHERE stage = 'full' AND repo_key = $repo_key
         ORDER BY card_id, verified_at, base_commit, tree_id`,
      )
      .all({ repo_key: repoKey });
    return z.array(StoredVerification).parse(rows);
  }

  /** The design version in the `session.start` event of a verifier session, or nulls. */
  #startDesign(session: string | undefined): {
    design_sha256: string | null;
    design_updated_at: string | null;
  } {
    const none = { design_sha256: null, design_updated_at: null };
    if (session === undefined) return none;
    const row = this.#db
      .query(
        `SELECT data FROM events WHERE kind = 'session.start'
           AND json_valid(data) AND json_extract(data, '$.session') = $session
           AND json_extract(data, '$.design_sha256') IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get({ session });
    const parsed = z.object({ data: z.string() }).safeParse(row);
    if (!parsed.success) return none;
    const d = z
      .object({ design_sha256: z.string(), design_updated_at: z.string() })
      .safeParse(JSON.parse(parsed.data.data));
    return d.success ? d.data : none;
  }

  /**
   * Stores a design content once, keyed by its sha256. Returns true when a row was added.
   */
  addDesignSnapshot(row: Omit<DesignSnapshotRow, "at">): boolean {
    return (
      this.#db
        .query(
          `INSERT INTO design_snapshots (sha256, doc_id, updated_at, title, content, at)
           VALUES ($sha256, $doc_id, $updated_at, $title, $content, $at)
           ON CONFLICT (sha256) DO NOTHING`,
        )
        .run({ ...row, at: this.#clock.now() }).changes === 1
    );
  }

  /** The stored design snapshot with this sha256, or undefined. */
  designSnapshot(sha256: string): DesignSnapshotRow | undefined {
    const row = this.#db
      .query("SELECT * FROM design_snapshots WHERE sha256 = $sha256")
      .get({ sha256 });
    return row === null ? undefined : DesignSnapshotRow.parse(row);
  }

  /** The newest stored snapshot of a document, or undefined. */
  latestDesignSnapshot(docId: string): DesignSnapshotRow | undefined {
    const row = this.#db
      .query(
        "SELECT * FROM design_snapshots WHERE doc_id = $docId ORDER BY at DESC, rowid DESC LIMIT 1",
      )
      .get({ docId });
    return row === null ? undefined : DesignSnapshotRow.parse(row);
  }

  /** Adds a session. A second live session with the same name is refused (throws). */
  insertSession(
    row: NewSession & {
      readonly secret_hash?: string | null;
      readonly repo_key?: string;
      readonly clone_root?: string;
      readonly extra_tools?: readonly string[];
      readonly launch_model?: string;
      readonly launch_runner?: SessionRow["launch_runner"];
      readonly launch_provider?: string;
      readonly native_session_id?: string;
      readonly tester?: true;
      readonly verifier?: true;
      /** The design version in the session's first message, when it holds one. */
      readonly design?: DesignStart;
      /** Who started the session: `tick` (with `rule`), a session id, or `owner`. */
      readonly by?: { readonly by: string; readonly rule?: string };
    },
    settings: SegmentSettings = {},
  ): void {
    const {
      by,
      secret_hash,
      repo_key,
      clone_root,
      extra_tools,
      launch_model,
      launch_runner,
      launch_provider,
      native_session_id,
      tester,
      verifier,
      design,
      ...fields
    } = row;
    const r = NewSession.parse(fields);
    this.#db
      .transaction(() => {
        this.#db
          .query(
            `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
          cwd, status, state, substate, seq, started_at, secret_hash, repo_key, clone_root,
          extra_tools, launch_model, tester, verifier, launch_runner, launch_provider,
          native_session_id)
         VALUES ($session_id, $name, $role, $card_id, $project, $machine, $runtime, $handle,
          $cwd, $status, $state, $substate, 1, $started_at, $secret_hash, $repo_key, $clone_root,
          $extra_tools, $launch_model, $tester, $verifier, $launch_runner, $launch_provider,
          $native_session_id)`,
          )
          .run({
            ...r,
            // A new row is running, or stopped with no recorded reason (a placeholder).
            ...placeOfColumns(r.status, null),
            secret_hash: secret_hash ?? null,
            repo_key: repo_key ?? null,
            clone_root: clone_root ?? null,
            extra_tools: extra_tools === undefined ? null : JSON.stringify(extra_tools),
            launch_model: launch_model ?? null,
            launch_runner: SessionRow.shape.launch_runner.parse(launch_runner) ?? null,
            launch_provider: SessionRow.shape.launch_provider.parse(launch_provider) ?? null,
            native_session_id: SessionRow.shape.native_session_id.parse(native_session_id) ?? null,
            tester: tester === true ? 1 : null,
            verifier: verifier === true ? 1 : null,
          });
        this.#openSegment(r, settings.at ?? r.started_at, settings);
        this.#recordStart(r, verifier === true, by, design);
      })
      .immediate();
  }

  /**
   * Logs `session.start` for a row that a start created, which names who asked for it. A row
   * written with no actor (a placeholder, an adopted row, a row a test makes) logs nothing.
   */
  #recordStart(
    r: Pick<NewSession, "session_id" | "role" | "card_id" | "machine" | "runtime">,
    verifier: boolean,
    by: { readonly by: string; readonly rule?: string } | undefined,
    design?: DesignStart,
  ): void {
    if (by === undefined || r.runtime === PENDING_ROW_RUNTIME) return;
    this.appendEvent("session.start", {
      ...(design === undefined
        ? {}
        : {
            design_sha256: design.sha256,
            design_updated_at: design.updated_at,
            design_in_message: design.in_message,
          }),
      session: r.session_id,
      role: r.role,
      card: r.card_id,
      machine: r.machine,
      verifier,
      by: by.by,
      ...(by.rule === undefined ? {} : { rule: by.rule }),
    });
  }

  /** Writes the segment row of a launch or resume. */
  #openSegment(
    r: Pick<NewSession, "session_id" | "role" | "card_id" | "project">,
    at: number,
    settings: SegmentSettings,
  ): void {
    this.#db
      .query(
        `INSERT INTO session_segments (session_id, started_at, role, card_id, project, model,
           effort, devd_version)
         VALUES ($session_id, $at, $role, $card_id, $project, $model, $effort, $version)`,
      )
      .run({
        session_id: r.session_id,
        at,
        role: r.role,
        card_id: r.card_id,
        project: r.project,
        model: settings.model ?? null,
        effort: settings.effort ?? null,
        version: settings.devd_version ?? VERSION,
      });
  }

  /** The session's segments, oldest first. */
  listSegments(sessionId: string): SegmentRow[] {
    return this.#db
      .query(
        "SELECT * FROM session_segments WHERE session_id = $id ORDER BY started_at, segment_id",
      )
      .all({ id: sessionId })
      .map((r) => SegmentRow.parse(r));
  }

  /**
   * Counts messages into the segment whose range [start, next start) holds the message's
   * time (a time before the first segment goes to the first). A message id already counted
   * is skipped, so a repeated read counts nothing twice. A message whose model differs from
   * its segment's requested model adds one to the segment's `model_mismatch`. Returns how
   * many messages were new.
   */
  recordSegmentMessages(sessionId: string, messages: readonly SegmentMessage[]): number {
    return this.#db
      .transaction(() => {
        const segments = this.listSegments(sessionId);
        const first = segments[0];
        if (first === undefined) return 0;
        let added = 0;
        for (const m of messages) {
          const own = segments.filter((g) => g.started_at <= m.at).at(-1) ?? first;
          const res = this.#db
            .query(
              `INSERT OR IGNORE INTO segment_messages (session_id, message_id, segment_id, model, at,
               input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, tool,
               cli_version)
             VALUES ($sid, $mid, $seg, $model, $at, $i, $cr, $cc, $o, $tool, $version)`,
            )
            .run({
              sid: sessionId,
              mid: m.id,
              seg: own.segment_id,
              model: m.model,
              at: m.at,
              i: m.usage.input_tokens,
              cr: m.usage.cache_read_tokens,
              cc: m.usage.cache_creation_tokens,
              o: m.usage.output_tokens,
              tool: m.tool ?? null,
              version: m.cli_version ?? null,
            });
          if (res.changes !== 1) continue;
          added++;
          if (own.model !== null && m.model !== own.model) {
            this.#db
              .query(
                "UPDATE session_segments SET model_mismatch = model_mismatch + 1 WHERE segment_id = $id",
              )
              .run({ id: own.segment_id });
          }
        }
        return added;
      })
      .immediate();
  }

  /** The tokens counted into a segment, summed per message model. */
  segmentTokens(segmentId: number): SegmentModelTokens[] {
    return this.#db
      .query(
        `SELECT model, SUM(input_tokens) AS input_tokens, SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cache_creation_tokens) AS cache_creation_tokens, SUM(output_tokens) AS output_tokens
         FROM segment_messages WHERE segment_id = $id GROUP BY model ORDER BY model`,
      )
      .all({ id: segmentId })
      .map((r) => SegmentModelTokens.parse(r));
  }

  /** The session's counted turns, oldest first, each with the model, tool and version it ran. */
  sessionTurns(sessionId: string): TurnRow[] {
    return this.#db
      .query(
        `SELECT message_id, model, tool, cli_version, at, input_tokens, cache_read_tokens,
           cache_creation_tokens, output_tokens
         FROM segment_messages WHERE session_id = $id ORDER BY at, message_id`,
      )
      .all({ id: sessionId })
      .map((r) => TurnRow.parse(r));
  }

  /**
   * The counted turns at or after `since` (epoch ms), summed per session, model, tool and UTC
   * day. `at` is the newest turn of the group, so it is in the same UTC day as each turn of it.
   */
  turnDays(since: number): TurnDay[] {
    return this.#db
      .query(
        `SELECT session_id, model, tool, MAX(at) AS at, SUM(input_tokens) AS input_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens,
           SUM(cache_creation_tokens) AS cache_creation_tokens,
           SUM(output_tokens) AS output_tokens
         FROM segment_messages WHERE at >= $since
         GROUP BY session_id, model, tool, at / 86400000 ORDER BY session_id, at`,
      )
      .all({ since })
      .map((r) => TurnDay.parse(r));
  }

  /** Every counted turn at or after `since` (epoch ms), one row each, oldest first. */
  turnsSince(since: number): (TurnDay & { readonly message_id: string })[] {
    return this.#db
      .query(
        `SELECT session_id, message_id, model, tool, at, input_tokens, cache_read_tokens,
           cache_creation_tokens, output_tokens
         FROM segment_messages WHERE at >= $since ORDER BY at, message_id`,
      )
      .all({ since })
      .map((r) => TurnDay.extend({ message_id: z.string() }).parse(r));
  }

  /**
   * The messages the owner sent by command (a session kind, or an old row with no kind) to
   * another address, at or after `since`: the time, the sender and the recipient.
   */
  ownerCommandMessages(since: number): { at: number; from: string; to: string }[] {
    return this.#db
      .query(
        `SELECT created_at AS at, from_addr AS "from", to_addr AS "to" FROM messages
         WHERE from_addr = 'owner' AND to_addr <> 'owner' AND created_at >= $since
           AND (message_kind IS NULL OR message_kind IN ('owner-line', 'session-ask', 'session-tell', 'session-answer'))
         ORDER BY id`,
      )
      .all({ since })
      .map((r) => z.object({ at: z.number(), from: z.string(), to: z.string() }).parse(r));
  }

  /** The first counted turn of each tool and model: its time. */
  firstTurnOfModels(): FirstModelTurn[] {
    return this.#db
      .query(
        `SELECT model, tool, MIN(at) AS at FROM segment_messages
         WHERE model IS NOT NULL GROUP BY model, tool ORDER BY model, tool`,
      )
      .all()
      .map((r) => FirstModelTurn.parse(r));
  }

  /** The distinct models of the counted turns at or after `since` (epoch ms), sorted. */
  turnModelsSince(since: number): string[] {
    return this.#db
      .query(
        "SELECT DISTINCT model FROM segment_messages WHERE at >= $since AND model IS NOT NULL ORDER BY model",
      )
      .all({ since })
      .map((r) => z.object({ model: z.string() }).parse(r).model);
  }

  /** The time of the session's newest counted turn; null when it has none. */
  newestTurnAt(sessionId: string): number | null {
    const row = this.#db
      .query("SELECT MAX(at) AS at FROM segment_messages WHERE session_id = $id")
      .get({ id: sessionId });
    return z.object({ at: z.number().int().nullable() }).parse(row).at;
  }

  /** Removes a session row and logs no exit event; for a row that never started. */
  deleteSession(sessionId: string): void {
    this.#db
      .transaction(() => {
        this.#dropSegments(sessionId);
        this.#db.query("DELETE FROM sessions WHERE session_id = $id").run({ id: sessionId });
      })
      .immediate();
  }

  #dropSegments(sessionId: string): void {
    this.#db.query("DELETE FROM segment_messages WHERE session_id = $id").run({ id: sessionId });
    this.#db.query("DELETE FROM session_segments WHERE session_id = $id").run({ id: sessionId });
  }

  /**
   * Deletes up to `limit` of the oldest `tick.timing` and `machine.busy` events, in one
   * statement and so one transaction. These kinds are telemetry no rule reads; they are now
   * written to the log. Returns the count deleted.
   */
  deleteTelemetryEvents(limit: number): number {
    this.#passReads?.clear();
    return this.#db
      .query(
        `DELETE FROM events WHERE id IN (SELECT id FROM events
           WHERE kind IN ('tick.timing', 'machine.busy') ORDER BY id LIMIT $limit)`,
      )
      .run({ limit }).changes;
  }

  /**
   * Deletes the given gone sessions in one transaction and logs one `sessions.pruned` event.
   * Every id is rechecked under the write lock: the row must be `gone`, and its start, its
   * resume (null passes) and its newest `session.exit`, `card.done` or `card.blocked` event
   * (none passes) must be at or before `olderThan`. If an id is unknown or fails, or a time
   * does not parse, the call throws and changes nothing. Events stay. Returns the count.
   */
  deleteSessions(ids: readonly string[], olderThan: string): number {
    const limit = Date.parse(olderThan);
    if (!Number.isFinite(limit)) {
      throw new RangeError(`olderThan is not a valid time: ${olderThan}`);
    }
    const unique = [...new Set(ids)];
    if (unique.length === 0) return 0;
    const run = this.#db.transaction((): number => {
      for (const id of unique) this.#assertPrunable(id, limit, olderThan);
      for (const id of unique) {
        this.#dropSegments(id);
        this.#db.query("DELETE FROM sessions WHERE session_id = $id").run({ id });
      }
      // A role blob that no manifest names is no longer needed; a named one is kept.
      this.#db.run(
        "DELETE FROM role_blobs WHERE sha256 NOT IN (SELECT sha256 FROM run_manifest_blobs)",
      );
      this.appendEvent("sessions.pruned", { count: unique.length });
      return unique.length;
    });
    return run.immediate();
  }

  /** Throws unless the session is gone and all its times are at or before `limit`. */
  #assertPrunable(id: string, limit: number, olderThan: string): void {
    const instant = (value: unknown, what: string): number => {
      const t = typeof value === "number" ? new Date(value).getTime() : Number.NaN;
      if (!Number.isFinite(t)) throw new RangeError(`session ${id} has an invalid ${what}`);
      return t;
    };
    const found = this.#db
      .query("SELECT status, started_at, resumed_at FROM sessions WHERE session_id = $id")
      .get({ id });
    if (found === null) throw new Error(`cannot delete unknown session ${id}`);
    const row = z
      .strictObject({ status: z.string(), started_at: z.unknown(), resumed_at: z.unknown() })
      .parse(found);
    if (row.status !== "gone") throw new Error(`cannot delete session ${id}: it is ${row.status}`);
    if (instant(row.started_at, "started_at") > limit) {
      throw new Error(`cannot delete session ${id}: it started after ${olderThan}`);
    }
    if (row.resumed_at !== null && instant(row.resumed_at, "resumed_at") > limit) {
      throw new Error(`cannot delete session ${id}: it resumed after ${olderThan}`);
    }
    const events = this.#db
      .query(
        `SELECT at FROM events
         WHERE kind IN ('session.exit', 'card.done', 'card.blocked')
           AND json_extract(data, '$.session') = $id`,
      )
      .all({ id });
    for (const e of z.array(z.strictObject({ at: z.unknown() })).parse(events)) {
      if (instant(e.at, "event time") > limit) {
        throw new Error(`cannot delete session ${id}: it has an event after ${olderThan}`);
      }
    }
  }

  /** Sets the handle and cwd of a live session, for a row reserved before its start. */
  fillSession(
    sessionId: string,
    fill: { handle: string; cwd: string; secret_hash?: string },
  ): boolean {
    const f = z
      .strictObject({
        handle: z.string().min(1),
        cwd: z.string().min(1),
        secret_hash: z.string().min(1).optional(),
      })
      .parse(fill);
    const res = this.#db
      .query(
        `UPDATE sessions SET handle = $handle, cwd = $cwd,
           secret_hash = COALESCE($secret_hash, secret_hash)
         WHERE session_id = $id AND status <> 'gone'`,
      )
      .run({ id: sessionId, handle: f.handle, cwd: f.cwd, secret_hash: f.secret_hash ?? null });
    return res.changes > 0;
  }

  /** Points a gone session at the machine it was started on again, with its new handle and cwd. */
  rehomeSession(
    sessionId: string,
    to: { machine: string; handle: string; cwd: string; clone_root?: string },
  ): boolean {
    const m = z
      .strictObject({
        machine: z.string().min(1),
        handle: z.string().min(1),
        cwd: z.string().min(1),
        clone_root: z.string().min(1).optional(),
      })
      .parse(to);
    const res = this.#db
      .query(
        `UPDATE sessions SET machine = $machine, handle = $handle, cwd = $cwd, clone_root = COALESCE($clone_root, clone_root), runtime = 'remote'
         WHERE session_id = $id AND status = 'gone'`,
      )
      .run({ id: sessionId, ...m, clone_root: m.clone_root ?? null });
    return res.changes > 0;
  }

  /** Replaces the tools and the model a session's resumes launch with; an absent field: none. */
  setLaunchChoice(
    sessionId: string,
    choice: { readonly extra_tools?: readonly string[]; readonly launch_model?: string },
  ): void {
    const c = z
      .strictObject({
        extra_tools: z.array(z.string().min(1)).optional(),
        launch_model: z.string().min(1).optional(),
      })
      .parse(choice);
    this.#db
      .query(
        "UPDATE sessions SET extra_tools = $tools, launch_model = $model WHERE session_id = $id",
      )
      .run({
        id: sessionId,
        tools: c.extra_tools === undefined ? null : JSON.stringify(c.extra_tools),
        model: c.launch_model ?? null,
      });
  }

  /** Binds the native ID once, only for the Codex launch that supplied the current proof. */
  bindNativeSession(
    sessionId: string,
    nativeSessionId: string,
    attemptHash: string,
    sessionStart = false,
  ): boolean {
    const nativeId = z.uuid().parse(nativeSessionId);
    const result = this.#db
      .query(
        `UPDATE sessions SET native_session_id = $nativeId,
           native_start_hash = CASE WHEN $sessionStart THEN $attemptHash ELSE native_start_hash END
         WHERE session_id = $sessionId AND secret_hash = $attemptHash
           AND runtime <> 'pending' AND COALESCE(launch_runner, runtime) = 'codex'
           AND status IN ('running', 'waiting-in-hook')
           AND (native_session_id IS NULL OR native_session_id = $nativeId)`,
      )
      .run({ sessionId, nativeId, attemptHash, sessionStart: Number(sessionStart) });
    return result.changes > 0;
  }

  /** Sets the conversation a session runs from now on. */
  setConversationId(sessionId: string, conversationId: string): void {
    this.#db
      .query("UPDATE sessions SET conversation_id = $conversation WHERE session_id = $id")
      .run({ id: sessionId, conversation: z.uuid().parse(conversationId) });
  }

  /** A SessionStart hook authenticated the current attempt for the expected conversation. */
  codexStartConfirmed(sessionId: string, nativeId: string, attemptHash: string): boolean {
    return (
      this.#db
        .query(
          `SELECT 1 FROM sessions WHERE session_id = $sessionId AND native_session_id = $nativeId
          AND secret_hash = $attemptHash AND native_start_hash = $attemptHash AND status IN ('running', 'waiting-in-hook')`,
        )
        .get({ sessionId, nativeId, attemptHash }) !== null
    );
  }

  /** Replaces the hash of a session's secret; the old secret stops working. */
  setSessionSecretHash(sessionId: string, hash: string): void {
    const h = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(hash);
    this.#db
      .query("UPDATE sessions SET secret_hash = $hash WHERE session_id = $id")
      .run({ id: sessionId, hash: h });
  }

  /**
   * The session row. In a tick pass it comes from one read of every session, which a write to
   * `sessions` drops; inside a transaction it is read from the store.
   */
  getSession(sessionId: string): SessionRow | null {
    const memo = this.#passReads;
    if (memo === null || this.#db.inTransaction) return this.#liveSession(sessionId);
    if (memo.sessions === null) {
      countStoreQuery("getSession", "whole");
      memo.sessionsMark = this.#touchedNow("sessions");
      const rows = this.#db.query("SELECT * FROM sessions").all().map(sessionRowOf);
      memo.sessions = new Map(rows.map((r) => [r.session_id, r]));
      memo.sessionsStale = false;
    } else if (memo.sessionsStale) {
      memo.sessionsStale = false;
      const { ids, mark } = this.#touched<string>("sessions", memo.sessionsMark);
      memo.sessionsMark = mark;
      if (ids.length > 0) {
        countStoreQuery("getSession");
        for (const id of ids) memo.sessions.delete(id);
        const rows = this.#db
          .query("SELECT * FROM sessions WHERE session_id IN (SELECT value FROM json_each($ids))")
          .all({ ids: JSON.stringify(ids) });
        for (const r of rows.map(sessionRowOf)) memo.sessions.set(r.session_id, r);
      }
    }
    const row = memo.sessions.get(sessionId);
    return row === undefined ? null : { ...row };
  }

  /** The session row as the store holds it now. */
  #liveSession(sessionId: string): SessionRow | null {
    countStoreQuery("getSession", this.#directRead());
    const row = this.#db
      .query("SELECT * FROM sessions WHERE session_id = $id")
      .get({ id: sessionId });
    return row === null ? null : sessionRowOf(row);
  }

  /** The hash of the session's secret; null for a session from before the secret or an unknown id. */
  sessionSecretHash(sessionId: string): string | null {
    const row = this.#db
      .query("SELECT secret_hash FROM sessions WHERE session_id = $id")
      .get({ id: sessionId });
    return row === null ? null : SessionColumns.pick({ secret_hash: true }).parse(row).secret_hash;
  }

  /** Sessions that hold a slot (running or waiting in a hook), oldest first. An unreachable one holds none. */
  runningSessions(): SessionRow[] {
    const rows = this.#db.query(RUNNING_SESSIONS_SQL).all();
    return rows.map(sessionRowOf);
  }

  /** The newest session with this name, using the same order as listSessions. */
  newestSessionNamed(name: string): SessionRow | null {
    const row = this.#db
      .query(
        "SELECT * FROM sessions WHERE name = $name ORDER BY started_at DESC, rowid DESC LIMIT 1",
      )
      .get({ name });
    return row === null ? null : sessionRowOf(row);
  }
  /** True when a session with this name has one of `statuses`. Reads only rows of the name. */
  hasSessionNamedIn(
    name: string,
    statuses: readonly Exclude<SessionRow["status"], "gone">[],
  ): boolean {
    const row = this.#db
      .query(SESSION_NAMED_IN_SQL)
      .get({ name, statuses: JSON.stringify(statuses) });
    return row !== null;
  }

  /** The newest engineer session for a card, using the same order as listSessions. */
  newestEngineerSession(card: string, buildersOnly = false): SessionRow | null {
    const row = this.#db
      .query(
        `SELECT * FROM sessions WHERE role = 'engineer' AND card_id = $card
         AND ($buildersOnly = 0 OR (verifier IS NOT 1 AND tester IS NOT 1))
         ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get({ card, buildersOnly: buildersOnly ? 1 : 0 });
    return row === null ? null : sessionRowOf(row);
  }

  /** The engineer sessions of a card in a project, live or gone, oldest first, as listSessions orders them. */
  engineerSessionsOfCard(card: string, project: string): SessionRow[] {
    countStoreQuery("engineerSessionsOfCard");
    const rows = this.#db
      .query(
        "SELECT * FROM sessions WHERE role = 'engineer' AND card_id = $card AND project = $project ORDER BY started_at, rowid",
      )
      .all({ card, project });
    return rows.map(sessionRowOf);
  }

  /** Whether an Engineer session of the card is not gone. One row is read, not every session. */
  hasLiveEngineer(card: string): boolean {
    const row = this.#db
      .query(
        "SELECT 1 AS live FROM sessions WHERE role = 'engineer' AND card_id = $card AND status <> 'gone' LIMIT 1",
      )
      .get({ card });
    return row !== null;
  }

  /** The sessions of one name, live or gone, in `listSessions` order. */
  sessionsNamed(name: string): SessionRow[] {
    const rows = this.#db
      .query("SELECT * FROM sessions WHERE name = $name ORDER BY started_at, rowid")
      .all({ name });
    return rows.map(sessionRowOf);
  }

  /**
   * The Engineer rows of a card, without rows that ended before any launch: gone, and still the
   * reserved handle `pending` (`neverLaunched` in `sessions/ref.ts` tests the same two fields).
   */
  engineerRowsOf(card: string): SessionRow[] {
    const rows = this.#db
      .query(
        "SELECT * FROM sessions WHERE name = $name AND NOT (status = 'gone' AND handle = 'pending') ORDER BY started_at, rowid",
      )
      .all({ name: `eng:${card}` });
    return rows.map(sessionRowOf);
  }

  /** Every session, live or gone, oldest first. */
  listSessions(): SessionRow[] {
    const read = (): SessionRow[] =>
      this.#db.query("SELECT * FROM sessions ORDER BY started_at, rowid").all().map(sessionRowOf);
    return this.#wholeRead("listSessions", SESSION_LIST, read, () =>
      this.#tableFingerprint("sessions", this.#columnsOf("sessions")),
    ).map((r) => ({ ...r }));
  }

  /**
   * One whole-table read. Inside a pass the first call reads the database and later calls answer
   * from that read until a write of this connection or a commit of another connection (a changed
   * `data_version`) could change it. Inside a transaction, and outside a pass, it reads each time.
   * Returns the remembered rows: the caller copies them before it hands them out.
   */
  #wholeRead<T>(
    method: string,
    keep: { get: (m: PassReads) => Kept<T> | null; set: (m: PassReads, k: Kept<T>) => void },
    read: () => T[],
    fingerprint: () => string,
  ): T[] {
    const memo = this.#passReads;
    if (memo === null || this.#db.inTransaction) {
      countStoreQuery(method, this.#directRead());
      return read();
    }
    const version = this.#dataVersion();
    const kept = keep.get(memo);
    if (kept !== null && kept.version === version) return kept.rows;
    // The fingerprint is taken before the read: a commit between them only costs one more read.
    const stamp = fingerprint();
    QUERIES.set(`${method}:check`, (QUERIES.get(`${method}:check`) ?? 0) + 1);
    if (kept !== null && kept.fingerprint === stamp) {
      // Another table changed: these rows are still right.
      kept.version = version;
      return kept.rows;
    }
    countStoreQuery(method, "whole");
    const rows = read();
    keep.set(memo, { version, fingerprint: stamp, rows });
    return rows;
  }

  /**
   * A string that changes when a row of `table` that `where` selects changes: its row count and
   * the quoted value of each of `columns`, in one query and without parsing a row.
   */
  #tableFingerprint(table: string, columns: readonly string[], where = ""): string {
    const cells = columns.map((c) => `quote("${c}")`).join(" || char(1) || ");
    const row = z
      .object({ n: z.number(), g: z.string().nullable() })
      .parse(
        this.#db
          .query(
            `SELECT count(*) AS n, group_concat(${cells}, char(2)) AS g FROM ${table} ${where}`,
          )
          .get(),
      );
    return `${row.n}:${row.g ?? ""}`;
  }

  /** The column names of `table`; the fingerprint of a whole row covers each of them. */
  #columnsOf(table: string): string[] {
    return z
      .array(z.object({ name: z.string() }))
      .parse(this.#db.query(`SELECT name FROM pragma_table_info('${table}')`).all())
      .map((c) => c.name);
  }

  /** Changes when another connection commits; this connection's own writes do not change it. */
  #dataVersion(): number {
    return z
      .object({ v: z.number() })
      .parse(this.#raw.query("SELECT data_version AS v FROM pragma_data_version").get()).v;
  }

  /** Changes whenever a write touches `sessions`; equal stamps mean equal rows. */
  changeStamp(): string {
    const r = z
      .object({ c: z.number(), v: z.number() })
      .parse(
        this.#db
          .query(
            "SELECT (SELECT n FROM temp.sessions_writes) AS c, (SELECT data_version FROM pragma_data_version) AS v",
          )
          .get(),
      );
    return `${r.c}:${r.v}`;
  }

  /** The sessions that are not gone, in `listSessions` order. */
  liveSessions(): SessionRow[] {
    const rows = this.#db
      .query("SELECT * FROM sessions WHERE status <> 'gone' ORDER BY started_at, rowid")
      .all();
    return rows.map(sessionRowOf);
  }

  /** The row id of every session, by session id. A row id grows with each insert. */
  sessionRowIds(): Map<string, number> {
    const rows = this.#db.query("SELECT session_id, rowid AS id FROM sessions").all();
    return new Map(
      z
        .array(z.object({ session_id: z.string(), id: z.number() }))
        .parse(rows)
        .map((r) => [r.session_id, r.id]),
    );
  }

  /**
   * The exit clears a session's wait. A live verifier that still has time to wait keeps it in a
   * `tick.wait-stop` event, so no start replaces it.
   */
  #keepVerifierWait(sessionId: string, hand: boolean): void {
    const row = this.#liveSession(sessionId);
    if (
      row === null ||
      row.status === "gone" ||
      row.verifier !== true ||
      row.card_id === null ||
      row.wait_reason == null ||
      row.wait_started_at == null
    )
      return;
    const until = row.wait_minutes == null ? null : row.wait_started_at + row.wait_minutes * 60_000;
    if (until !== null && this.#clock.now() >= until) return;
    // The tick wrote the stop as an intent before it stopped the session: one stop for each wait.
    if (this.eventExists("tick.wait-stop", { session: sessionId, started: row.wait_started_at }))
      return;
    const condition = parseStopCondition(row.wait_until ?? "");
    this.appendEvent("tick.wait-stop", {
      session: sessionId,
      card: row.card_id,
      project: row.project,
      until,
      reason: row.wait_reason,
      started: row.wait_started_at,
      rule: "waiting",
      hand,
      ...(condition === null ? {} : { condition: stopConditionField(condition) }),
    });
  }

  /** The exit keeps the declared wait of a verifier or an Engineer as a stop record. */
  #keepWait(sessionId: string, rule: string | undefined): void {
    this.#keepVerifierWait(sessionId, rule !== "waiting");
    if (rule !== "waiting") this.#keepEngineerWait(sessionId);
  }

  /**
   * An exit that is not the `waiting` stop keeps the typed wait of an Engineer in a `tick.wait-stop`
   * event of rule `exit`, once for each declaration, so the level step can resume it. A Done card,
   * a note with no condition and no duration, and a verifier write nothing here.
   */
  #keepEngineerWait(sessionId: string): void {
    const row = this.#liveSession(sessionId);
    if (
      row === null ||
      row.status === "gone" ||
      row.role !== "engineer" ||
      row.verifier === true ||
      row.project === null ||
      row.card_id === null ||
      row.wait_reason == null ||
      row.wait_started_at == null ||
      !isStopCondition(row) ||
      this.eventExists("card.done", { card: row.card_id }) ||
      this.eventExists("tick.wait-stop", { session: sessionId, started: row.wait_started_at })
    )
      return;
    this.appendEvent("tick.wait-stop", waitStopData(row, row.project, "exit"));
  }

  /**
   * The one writer of a session's stored state. It moves the session to `state` and `substate`,
   * raises `seq`, writes `status` and `exit_reason` as the output of the new place, and appends
   * one `session.moved` event (from, to, cause), in one transaction. A call whose `expectedSeq` is
   * not the stored `seq` changes nothing. A move outside the table of allowed moves throws. Returns
   * the stored row.
   */
  moveSession(
    sessionId: string,
    expectedSeq: number,
    state: SessionLevel,
    substate: SessionSubstate,
    cause: string,
  ): SessionRow {
    checkPlace(state, substate);
    return this.#db
      .transaction(() => {
        const row = this.#liveSession(sessionId);
        if (row === null) throw new Error(`session ${sessionId} is unknown`);
        if (row.seq !== expectedSeq) return row;
        const from: Place = { state: row.state, substate: row.substate };
        if (!moveAllowed(from, { state, substate }))
          throw new Error(
            `session ${sessionId} may not move from ${from.state}/${from.substate} to ${state}/${substate}`,
          );
        const out = columnsOf(substate);
        const res = this.#db
          .query(
            `UPDATE sessions SET state = $state, substate = $substate, seq = seq + 1,
             status = $status, exit_reason = $reason
           WHERE session_id = $id AND seq = $seq`,
          )
          .run({
            id: sessionId,
            seq: expectedSeq,
            state,
            substate,
            status: out.status,
            reason: out.exit_reason,
          });
        if (res.changes !== 1) return row;
        this.appendEvent("session.moved", {
          session: sessionId,
          name: row.name,
          card: row.card_id,
          from: `${from.state}/${from.substate}`,
          to: `${state}/${substate}`,
          cause,
        });
        const moved = this.#liveSession(sessionId);
        if (moved === null) throw new Error(`session ${sessionId} is unknown`);
        return moved;
      })
      .immediate();
  }

  /**
   * Records that a live session has ended: `reason` when devd ended it, null when it
   * ended by itself. A null reason becomes `blocked` when the session's latest outcome
   * event in this attempt is a `card.blocked`: the block came first, and only the order
   * of the stop and the poll decided who recorded the exit. Logs a `session.exit` event.
   * Returns false, and changes nothing, when the session is unknown or already gone.
   */
  recordSessionExit(
    sessionId: string,
    reason: ExitReason | null,
    by?: string,
    stop?: { readonly actor: string; readonly reason: string },
    rule?: { readonly name: string; readonly why: string },
    took?: { readonly path: "exit" | "term" | "kill"; readonly survivors?: number | undefined },
  ): boolean {
    const given = ExitReason.nullable().parse(reason);
    return this.#db
      .transaction(() => {
        const before = this.#liveSession(sessionId);
        if (before === null || before.state !== "running") return false;
        const r = this.#exitReason(sessionId, given);
        this.#keepWait(sessionId, rule?.name);
        const place = placeOfColumns("gone", r);
        this.moveSession(
          sessionId,
          before.seq,
          place.state,
          place.substate,
          `exit:${by ?? r ?? "ended"}`,
        );
        this.#clearForExit(sessionId, stop);
        const row = this.#liveSession(sessionId);
        this.appendEvent("session.exit", {
          session: sessionId,
          name: row?.name ?? null,
          card: row?.card_id ?? null,
          reason: by ?? r,
          // How the unit ended: a stop records its path; a unit that ended by itself is `ended`.
          ...exitPathData(given, took),
          ...(rule === undefined ? {} : { rule: rule.name, why: rule.why }),
        });
        // The tick's no-progress stop sends its own message, with the reason.
        const stoppedByPerson =
          given === "stop" && (by === "em" || by === "tick" || by?.startsWith("tl:") === true);
        if (
          row !== null &&
          row.role === "engineer" &&
          row.project !== null &&
          row.card_id !== null &&
          !stoppedByPerson
        ) {
          const how = this.#engineerExitHow(row.session_id, row.card_id, r, row.project);
          this.addDevdMessage({
            kind: engineerExitKind(how),
            type: "message",
            from: "devd",
            to: `tl:${row.project}`,
            text: `${row.card_id} ended (${how})`,
            // A status line: the next-card wake the tick sends is the one that matters.
            urgency: "low",
          });
        }
        return true;
      })
      .immediate();
  }

  /** Clears the facts of a live session that its exit ends, and records who stopped it. */
  #clearForExit(
    sessionId: string,
    stop: { readonly actor: string; readonly reason: string } | undefined,
  ): void {
    this.#db
      .query(
        `UPDATE sessions SET
           unreachable_error = NULL, power_state = NULL, last_activity_at = NULL, liveness = NULL, unreachable_since = NULL, unreachable_from = NULL,
           stop_actor = $actor, stop_reason = $stopReason,
           wait_reason = NULL, wait_started_at = NULL, wait_minutes = NULL, wait_until = NULL,
           wait_total_reason = NULL, wait_total_minutes = NULL
         WHERE session_id = $id`,
      )
      .run({ id: sessionId, actor: stop?.actor ?? null, stopReason: stop?.reason ?? null });
  }

  /**
   * Hands the open items of the project's earlier TL sessions to the TL session `tlId`, and
   * sends a notice for each blocked Engineer that no TL session has been told about. It all
   * runs in one write transaction. When `tlId` is not the project's newest TL session, it
   * changes nothing. Returns the number of items moved and notices sent.
   */
  replayToTl(tlId: string): number {
    return this.atomicallyNow(() => {
      const me = this.#liveSession(tlId);
      if (me === null || me.role !== "tl" || me.project === null) return 0;
      const tls = this.listSessions().filter((s) => s.role === "tl" && s.project === me.project);
      if (tls.at(-1)?.session_id !== tlId) return 0;
      const earlier = tls.filter((s) => s.session_id !== tlId).map((s) => s.session_id);
      let count = 0;
      if (earlier.length > 0) {
        count += this.#db
          .query(
            `UPDATE messages SET to_addr = ?
             WHERE acked_at IS NULL AND to_addr IN (${earlier.map(() => "?").join(",")})`,
          )
          .run(tlId, ...earlier).changes;
      }
      count += this.#noticeBlocked(me.project, tlId, [
        `tl:${me.project}`,
        ...tls.map((s) => s.session_id),
      ]);
      return count;
    });
  }

  /** Sends `tlId` a notice for each blocked Engineer of the project that no TL was told about. */
  #noticeBlocked(project: string, tlId: string, addrs: readonly string[]): number {
    let count = 0;
    for (const e of this.listSessions()) {
      if (e.role !== "engineer" || e.project !== project || e.card_id === null) continue;
      if (e.exit_reason !== "blocked") continue;
      const card = e.card_id;
      const text = `${card} ended (${this.#engineerExitHow(e.session_id, card, "blocked", project)})`;
      // A notice that quoted the reason in full, that still had the old suffix, or that named
      // any matching ask of this session (a retried ask is newer than the notice) counts as told.
      const full = `${card} ended (${this.#engineerExitHow(e.session_id, card, "blocked", null)})`;
      const reason = this.blockedReason(e.session_id);
      const asks = reason === null ? [] : this.#blockedAsks(e.session_id, project, reason);
      const forms = [
        text,
        full,
        `${full}; a slot is free`,
        ...asks.map((id) => `${card} ended (blocked: see ask ${id})`),
      ];
      const told = this.#db
        .query(
          `SELECT 1 FROM messages WHERE text IN (${forms.map(() => "?").join(",")}) AND to_addr IN (${addrs.map(() => "?").join(",")}) LIMIT 1`,
        )
        .get(...forms, ...addrs);
      if (told !== null) continue;
      this.addDevdMessage({
        kind: "tl-handoff-notice",
        type: "message",
        from: "devd",
        to: tlId,
        text,
        urgency: "low",
      });
      count += 1;
    }
    return count;
  }

  /** The session's `card.blocked` and `card.done` events, oldest first. */
  #outcomes(sessionId: string): EventRow[] {
    return this.sessionEvents(sessionId).filter(
      (e) => e.kind === "card.blocked" || e.kind === "card.done",
    );
  }

  /**
   * Records who stopped the current attempt of a session that is already gone, after the
   * stop of its process succeeded. Changes nothing for a live or unknown session.
   */
  recordStopOfGone(sessionId: string, actor: string, reason: string): boolean {
    const res = this.#db
      .query(
        `UPDATE sessions SET stop_actor = $actor, stop_reason = $reason
         WHERE session_id = $id AND status = 'gone'`,
      )
      .run({ id: sessionId, actor, reason });
    return res.changes === 1;
  }

  /**
   * The exit reason to store. No given reason, or a stop, means blocked when the attempt
   * reported a block; so does a clean end. The audit then decides from the recorded actor whether to skip it.
   */
  #exitReason(sessionId: string, given: ExitReason | null) {
    if (given !== null && given !== "stop" && given !== "ended") return given;
    return this.#blockedInAttempt(sessionId) ? "blocked" : given;
  }

  /** True when the session's latest outcome event is a `card.blocked` of its current attempt. */
  #blockedInAttempt(sessionId: string): boolean {
    const latest = this.#outcomes(sessionId).at(-1);
    return latest?.kind === "card.blocked" && latest.id > this.sessionAttempt(sessionId);
  }

  /**
   * The reason text of the session's latest `card.blocked` event, or null when it has
   * none or its exit reason is not `blocked`.
   */
  blockedReason(sessionId: string): string | null {
    if (this.#liveSession(sessionId)?.exit_reason !== "blocked") return null;
    const event = this.#outcomes(sessionId).findLast((e) => e.kind === "card.blocked");
    return typeof event?.data.reason === "string" ? event.data.reason : null;
  }

  /**
   * How an Engineer's exit reads in the tell to its TL. A blocked exit names the Engineer's
   * ask of the same reason to a TL of `project` instead of repeating the reason; with a null
   * `project`, or no such ask, it quotes the reason.
   */
  #engineerExitHow(
    sessionId: string,
    card: string,
    reason: ExitReason | null,
    project: string | null,
  ): string {
    const landed = (text: string): string => {
      const id = CardId.safeParse(card);
      const sha = id.success ? this.landingCommit(id.data) : null;
      return sha === null ? text : `${text}; landed at ${sha.slice(0, 12)}`;
    };
    if (reason === "stop") return landed("stopped");
    if (reason === "idle") return landed("stopped idle after 2 nudges");
    if (reason === "wall-time") return landed("stopped at the wall-time limit");
    // An outcome of an earlier attempt does not describe this exit, unless the exit is blocked.
    const attempt = reason === "blocked" ? 0 : this.sessionAttempt(sessionId);
    const outcome = this.cardEvents(card)
      .filter((e) => e.kind === "card.blocked" || e.kind === "card.done")
      .filter((e) => e.data.session === sessionId && e.id > attempt)
      .at(-1);
    if (outcome?.kind === "card.blocked") {
      const why = typeof outcome.data.reason === "string" ? outcome.data.reason : "";
      const [ask] = project === null ? [] : this.#blockedAsks(sessionId, project, why);
      return ask === undefined ? `blocked: ${why}` : `blocked: see ask ${ask}`;
    }
    if (outcome?.kind === "card.done" || reason === "done") return "done";
    return landed("process gone");
  }

  /**
   * The ids, newest first, of the asks from `sessionId` to `tl:<project>` or to one of the
   * project's TL sessions (a handover moves asks there) whose text is `reason`, alone or
   * followed by a newline and the `devd stuck` context line.
   */
  #blockedAsks(sessionId: string, project: string, reason: string): number[] {
    const addrs = [
      `tl:${project}`,
      ...this.listSessions()
        .filter((s) => s.role === "tl" && s.project === project)
        .map((s) => s.session_id),
    ];
    const rows = z.array(z.object({ id: z.number(), text: z.string() })).parse(
      this.#db
        .query(
          `SELECT id, text FROM messages WHERE type = 'ask' AND from_addr = ?
             AND to_addr IN (${addrs.map(() => "?").join(",")}) ORDER BY id DESC`,
        )
        .all(sessionId, ...addrs),
    );
    return rows
      .filter((m) => m.text === reason || m.text.startsWith(`${reason}\n`))
      .map((m) => m.id);
  }

  /**
   * Records a successful resume of a gone session: running again, `resumed_at` now and
   * no exit reason. Logs a `session.resume` event with `by`, who resumed it (the tick, with the
   * `rule` that acted, a session id, or `owner`). Returns false, and changes nothing,
   * when the session is unknown or not gone.
   */
  markSessionResumed(
    sessionId: string,
    settings: SegmentSettings = {},
    continuation?: { readonly actor: string; readonly instruction: string },
    override?: number,
    who?: { readonly by: string; readonly rule?: string; readonly stopId?: number },
  ): boolean {
    return this.#db
      .transaction(() => {
        const before = this.#liveSession(sessionId);
        if (before === null || before.state === "running") return false;
        this.moveSession(sessionId, before.seq, "running", "active", "resume");
        this.#db
          .query(
            `UPDATE sessions SET resumed_at = $at,
             unreachable_error = NULL, power_state = NULL, last_activity_at = NULL, liveness = NULL, unreachable_since = NULL, unreachable_from = NULL,
             final_usage_at = NULL, blocks_in_row = 0, idle_since = NULL,
             nudges_in_attempt = 0, stopping_since = NULL, stop_actor = NULL, stop_reason = NULL
           WHERE session_id = $id`,
          )
          .run({ id: sessionId, at: this.#clock.now() });
        this.restartProgress(sessionId);
        const row = this.#liveSession(sessionId);
        if (row !== null) this.#openSegment(row, settings.at ?? this.#clock.now(), settings);
        this.appendEvent("session.resume", {
          session: sessionId,
          ...(continuation === undefined ? {} : { continuation }),
          ...(override === undefined ? {} : { override }),
          ...resumeFields(who),
        });
        return true;
      })
      .immediate();
  }

  /**
   * Counts an automatic resume of a session that was just resumed, and logs a
   * `session.auto-resume` event with its cause.
   */
  recordAutoResume(sessionId: string, cause: AutoResumeCause): void {
    this.#db
      .transaction(() => {
        this.#db
          .query("UPDATE sessions SET auto_resumes = auto_resumes + 1 WHERE session_id = $id")
          .run({ id: sessionId });
        this.appendEvent("session.auto-resume", { session: sessionId, cause });
      })
      .immediate();
  }

  /** The resume backoff of the session, or null when its last resume was not refused. */
  resumeBackoff(sessionId: string): ResumeBackoff | null {
    const row = this.#db
      .query("SELECT refusals, reason, until_at FROM resume_backoff WHERE session_id = $id")
      .get({ id: sessionId });
    if (row === null) return null;
    const r = z
      .strictObject({ refusals: z.number(), reason: z.string(), until_at: z.number() })
      .parse(row);
    return { refusals: r.refusals, reason: r.reason, until: r.until_at };
  }

  /**
   * Counts a refused resume and sets the deadline: 60 s, doubling per refusal, up to 30 min.
   * The reason is cut to its first line. An event is written when the backoff starts and when
   * the reason changes; the count stays across a change.
   */
  recordResumeRefusal(sessionId: string, reason: string): ResumeBackoff {
    const why = reason.split("\n", 1)[0] ?? "";
    return this.#db
      .transaction(() => {
        const prev = this.resumeBackoff(sessionId);
        const refusals = (prev?.refusals ?? 0) + 1;
        const wait = Math.min(
          RESUME_BACKOFF_FIRST_MS * 2 ** Math.min(refusals - 1, 30),
          RESUME_BACKOFF_MAX_MS,
        );
        const until = this.#clock.now() + wait;
        this.#db
          .query(
            `INSERT INTO resume_backoff (session_id, refusals, reason, until_at)
           VALUES ($id, $refusals, $reason, $until)
           ON CONFLICT (session_id) DO UPDATE SET
             refusals = $refusals, reason = $reason, until_at = $until`,
          )
          .run({ id: sessionId, refusals, reason: why, until });
        if (prev === null || prev.reason !== why) {
          this.appendEvent("session.resume-refused", {
            session: sessionId,
            reason: why,
            refusals,
            retry_at: until,
          });
        }
        return { refusals, reason: why, until };
      })
      .immediate();
  }

  /** Forgets the resume backoff of the session. */
  clearResumeBackoff(sessionId: string): void {
    this.#db.query("DELETE FROM resume_backoff WHERE session_id = $id").run({ id: sessionId });
  }

  /** The time before which the tick tries no repair action for the card, or null. */
  repairBackoffUntil(card: string): number | null {
    const row = this.#db
      .query("SELECT until_at FROM repair_backoff WHERE card_id = $card")
      .get({ card });
    return row === null ? null : z.strictObject({ until_at: z.number() }).parse(row).until_at;
  }

  /** Counts a failed repair action of the card: 30 min, doubling per failure, up to 6 hours. */
  recordRepairFailure(card: string): void {
    this.#db
      .transaction(() => {
        const row = this.#db
          .query("SELECT failures FROM repair_backoff WHERE card_id = $card")
          .get({ card });
        const failures =
          (row === null ? 0 : z.strictObject({ failures: z.number() }).parse(row).failures) + 1;
        const wait = Math.min(
          REPAIR_BACKOFF_FIRST_MS * 2 ** Math.min(failures - 1, 30),
          REPAIR_BACKOFF_MAX_MS,
        );
        this.#db
          .query(
            `INSERT INTO repair_backoff (card_id, failures, until_at) VALUES ($card, $failures, $until)
             ON CONFLICT (card_id) DO UPDATE SET failures = $failures, until_at = $until`,
          )
          .run({ card, failures, until: this.#clock.now() + wait });
      })
      .immediate();
  }

  /** Forgets the repair backoff of the card. */
  clearRepairBackoff(card: string): void {
    this.#db.query("DELETE FROM repair_backoff WHERE card_id = $card").run({ card });
  }

  /** How many times devd resumed the session for `cause`. */
  autoResumesOf(sessionId: string, cause: AutoResumeCause): number {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM events WHERE kind = 'session.auto-resume'
           AND json_extract(data, '$.session') = $id AND json_extract(data, '$.cause') = $cause`,
      )
      .get({ id: sessionId, cause });
    return z.strictObject({ n: z.number() }).parse(row).n;
  }

  /** How many times devd resumed the session for `cause` after time `since` (ms). */
  autoResumesSince(sessionId: string, cause: AutoResumeCause, since: number): number {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM events WHERE kind = 'session.auto-resume' AND at > $since
           AND json_extract(data, '$.session') = $id AND json_extract(data, '$.cause') = $cause`,
      )
      .get({ id: sessionId, cause, since });
    return z.strictObject({ n: z.number() }).parse(row).n;
  }

  /** When devd last resumed the session on its own (for `cause`, when given), or null. */
  lastAutoResumeAt(sessionId: string, cause: AutoResumeCause | null = null): number | null {
    const row = this.#db
      .query(
        `SELECT MAX(at) AS at FROM events WHERE kind = 'session.auto-resume'
           AND json_extract(data, '$.session') = $id
           AND ($cause IS NULL OR json_extract(data, '$.cause') = $cause)`,
      )
      .get({ id: sessionId, cause });
    return z.strictObject({ at: z.number().nullable() }).parse(row).at;
  }

  /**
   * Stores one `tell` that the session hit its resume rate, and a `session.resume-rate-told`
   * event. Returns false, and stores nothing, when the latest such event is newer than the
   * session's latest automatic resume: one tell for each episode.
   */
  recordResumeRateTell(sessionId: string, to: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        const row = this.#db
          .query(
            `SELECT
               (SELECT MAX(id) FROM events WHERE kind = 'session.resume-rate-told'
                  AND json_extract(data, '$.session') = $id) AS told,
               (SELECT MAX(id) FROM events WHERE kind = 'session.auto-resume'
                  AND json_extract(data, '$.session') = $id) AS resumed`,
          )
          .get({ id: sessionId });
        const { told, resumed } = z
          .strictObject({ told: z.number().nullable(), resumed: z.number().nullable() })
          .parse(row);
        if (told !== null && (resumed === null || told > resumed)) return false;
        this.addDevdMessage({
          kind: this.#isLeadAddress(to) ? "session-resume-rate-lead" : "session-resume-rate-em",
          type: "message",
          from: "poll",
          to,
          text,
        });
        this.appendEvent("session.resume-rate-told", { session: sessionId, to });
        return true;
      })
      .immediate();
  }

  /** The hold row of a tick step and scope; null when the step never failed. */
  tickStepHold(
    step: string,
    scope: string,
  ): {
    readonly failures: number;
    readonly state: "open" | "held" | "released";
    readonly held_at: number | null;
    readonly last_error: string | null;
  } | null {
    const row = this.#db
      .query(
        "SELECT failures, state, held_at, last_error FROM tick_step_holds WHERE step = $step AND scope = $scope",
      )
      .get({ step, scope });
    if (row === null) return null;
    return z
      .strictObject({
        failures: z.number().int(),
        state: z.enum(["open", "held", "released"]),
        held_at: z.number().int().nullable(),
        last_error: z.string().nullable(),
      })
      .parse(row);
  }

  /**
   * Records that a pass ran the step. A pass that finished it resets the count and releases a
   * hold (one `tick.step-released` event). A failed pass adds one to the count; at `limit` the
   * step is held: one row, one `tick.step-held` event and one message to the chief of staff
   * (the em address), in one transaction. A failed retry of a held step adds nothing but moves
   * `held_at` to this run, which sets the next retry. Returns what changed.
   */
  recordTickStepRun(
    step: string,
    scope: string,
    failed: string | null,
    limit: number,
  ): "held" | "released" | null {
    return this.#db
      .transaction((): "held" | "released" | null => {
        const was = this.tickStepHold(step, scope);
        return failed === null
          ? this.#stepFinished(step, scope, was?.state ?? null)
          : this.#stepFailed(step, scope, failed, limit, was);
      })
      .immediate();
  }

  #stepFinished(step: string, scope: string, was: string | null): "released" | null {
    if (was === null) return null;
    this.#db
      .query(
        `UPDATE tick_step_holds SET failures = 0, state = CASE state WHEN 'held' THEN 'released' ELSE state END
         WHERE step = $step AND scope = $scope`,
      )
      .run({ step, scope });
    if (was !== "held") return null;
    this.appendEvent("tick.step-released", { step, scope });
    return "released";
  }

  #stepFailed(
    step: string,
    scope: string,
    error: string,
    limit: number,
    was: { readonly failures: number; readonly state: string } | null,
  ): "held" | null {
    const now = this.#clock.now();
    if (was?.state === "held") {
      this.#db
        .query(
          "UPDATE tick_step_holds SET held_at = $now, last_error = $error WHERE step = $step AND scope = $scope",
        )
        .run({ step, scope, now, error });
      return null;
    }
    const failures = (was?.failures ?? 0) + 1;
    const hold = failures >= limit;
    this.#db
      .query(
        `INSERT INTO tick_step_holds (step, scope, failures, state, held_at, last_error)
         VALUES ($step, $scope, $failures, $state, $held_at, $error)
         ON CONFLICT (step, scope) DO UPDATE SET failures = $failures, state = $state,
           held_at = $held_at, last_error = $error`,
      )
      .run({
        step,
        scope,
        failures,
        state: hold ? "held" : "open",
        held_at: hold ? now : null,
        error,
      });
    if (!hold) return null;
    this.appendEvent("tick.step-held", { step, scope, failures, error });
    this.addDevdMessage({
      kind: "tick-error-run",
      type: "message",
      from: "devd",
      to: "em",
      text:
        `devd tick holds the step ${step}${scope === "" ? "" : ` of ${scope}`} after ${failures} failed passes in a row. ` +
        `Last error: ${error}. Every other step still runs. The tick retries the step on its own.`,
    });
    return "held";
  }

  /** The id of the newest `resume.reset` event of the session; 0 when there is none. */
  #lastResumeReset(sessionId: string): number {
    const row = this.#db
      .query(
        `SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE kind = 'resume.reset'
           AND json_extract(data, '$.session') = $id`,
      )
      .get({ id: sessionId });
    return z.strictObject({ id: z.number() }).parse(row).id;
  }

  /** How many resumes of the session failed with "worktree missing" since the last reset. */
  worktreeMissingCount(sessionId: string): number {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM events WHERE kind = 'resume.worktree-missing'
           AND json_extract(data, '$.session') = $id AND id > $since`,
      )
      .get({ id: sessionId, since: this.#lastResumeReset(sessionId) });
    return z.strictObject({ n: z.number() }).parse(row).n;
  }

  /** True when devd gave up resuming the session after repeated "worktree missing" failures. */
  resumeGaveUp(sessionId: string): boolean {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM events WHERE kind = 'resume.gave-up'
           AND json_extract(data, '$.session') = $id AND id > $since`,
      )
      .get({ id: sessionId, since: this.#lastResumeReset(sessionId) });
    return z.strictObject({ n: z.number() }).parse(row).n > 0;
  }

  /**
   * Counts one resume of the session that failed with "worktree missing". The `limit`th
   * failure writes the `resume.gave-up` event and one tell to the EM in the same
   * transaction. A session that is given up is not counted again. Returns true when this
   * call gave the session up.
   */
  recordWorktreeMissing(sessionId: string, limit: number, reason: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        if (this.resumeGaveUp(sessionId)) return false;
        this.appendEvent("resume.worktree-missing", { session: sessionId });
        if (this.worktreeMissingCount(sessionId) < limit) return false;
        this.appendEvent("resume.gave-up", { session: sessionId, reason });
        this.addDevdMessage({
          kind: "resume-gave-up",
          type: "message",
          from: "devd",
          to: "em",
          text,
        });
        return true;
      })
      .immediate();
  }

  /**
   * Restarts the "worktree missing" count of the session at 0, clears a give-up and deletes its
   * resume backoff row, in one transaction. `landing`
   * is stored on the event, so a later read can tell a reset made for that card and commit.
   */
  resetResumeCount(sessionId: string, landing?: { card: string; commit: string }): void {
    this.#db
      .transaction((): void => {
        const row = this.resumeBackoff(sessionId) !== null;
        if (this.worktreeMissingCount(sessionId) === 0 && !this.resumeGaveUp(sessionId) && !row)
          return;
        this.clearResumeBackoff(sessionId);
        this.appendEvent("resume.reset", { session: sessionId, ...landing });
      })
      .immediate();
  }

  /** How many times devd resumed the session because its process ended by itself. */
  crashResumes(sessionId: string): number {
    return this.autoResumesOf(sessionId, "crash");
  }

  /**
   * Records an Engineer's proof of one numbered criterion against the commit it ran on.
   * Returns the event id. Only the newest proof of a criterion counts.
   */
  recordProof(p: ProofInput): number {
    return this.appendEvent("proof.posted", EventData.parse(definedOnly(ProofInput.parse(p))));
  }

  /** Stores one run of a card's failing command on the base as a `card.cause-run` event. */
  recordCauseRun(run: CauseRun): number {
    return this.appendEvent("card.cause-run", EventData.parse(CauseRun.parse(run)));
  }

  /** The card's stored runs of its failing command, oldest first. */
  causeRuns(card: string): CauseRun[] {
    return this.cardEventsOfKind(card, "card.cause-run").flatMap((e) => {
      const row = CauseRun.safeParse(e.data);
      return row.success ? [row.data] : [];
    });
  }

  /** The newest proof of each criterion the card has a proof for, in criterion order. */
  cardProofs(card: string): ProofRow[] {
    const newest = new Map<number, ProofRow>();
    for (const e of this.cardEventsOfKind(card, "proof.posted")) {
      const row = ProofRow.safeParse({ ...e.data, at: e.at });
      if (row.success) newest.set(row.data.criterion, row.data);
    }
    return [...newest.values()].sort((a, b) => a.criterion - b.criterion);
  }

  /** True when the card has a `card.done` event that records an already-satisfied finish. */
  hasCardSatisfied(card: string): boolean {
    return this.cardEventsOfKind(card, "card.done").some(
      (e) => typeof e.data.satisfied === "string",
    );
  }

  /**
   * How many cards finished by landing and how many by a verified already-satisfied outcome.
   * Each card counts once. A landed card has a merge time and a `card.done`; an
   * already-satisfied card has a `card.done` that names the satisfied commit and no merge
   * time. A card closed by an override has no `card.done`, so it is in neither count.
   */
  doneCounts(): { landed: number; satisfied: number } {
    const count = (satisfied: boolean, merged: boolean): number =>
      z.strictObject({ n: z.number().int() }).parse(
        this.#db
          .query(
            `SELECT COUNT(DISTINCT json_extract(e.data, '$.card')) AS n
               FROM events e LEFT JOIN cards c ON c.card_id = json_extract(e.data, '$.card')
               WHERE e.kind = 'card.done' AND (c.merge_time IS NOT NULL) = $merged
                 AND COALESCE(json_type(e.data, '$.satisfied') = 'text', 0) = $satisfied`,
          )
          .get({ satisfied: satisfied ? 1 : 0, merged: merged ? 1 : 0 }),
      ).n;
    return { landed: count(false, true), satisfied: count(true, false) };
  }

  /**
   * True when the card has a `card.done` event after its newest `card.landed` and after its
   * newest `verify.sent-back` or `verify.reopened`, and after its newest move out of done.
   */
  hasCardDone(card: string): boolean {
    const memo = this.#passReads;
    const kept = memo?.cards.get(card);
    if (kept !== undefined) return kept;
    const done = this.#hasCardDone(card);
    memo?.cards.set(card, done);
    return done;
  }

  #hasCardDone(card: string): boolean {
    // The kind test comes first, so the JSON of the other events is never read.
    const row = this.#db.query(HAS_CARD_DONE_SQL).get({ card });
    return row !== null;
  }

  /**
   * Stores one `tell` that the session ended by itself a second time, and a
   * `session.crash-told` event that remembers it. Returns false, and stores nothing,
   * when the session already has that event.
   */
  recordCrashTell(sessionId: string, to: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        const told = this.#db
          .query(
            `SELECT 1 AS found FROM events WHERE kind = 'session.crash-told'
               AND json_extract(data, '$.session') = $id LIMIT 1`,
          )
          .get({ id: sessionId });
        if (told !== null) return false;
        this.addDevdMessage({
          kind: this.#isLeadAddress(to) ? "session-crash-lead" : "session-crash-em",
          type: "message",
          from: "poll",
          to,
          text,
        });
        this.appendEvent("session.crash-told", { session: sessionId, to });
        return true;
      })
      .immediate();
  }

  /**
   * Stores one `tell` that an Engineer used its automatic message resumes, and a
   * `session.resume-cap-told` event. Returns false, and stores nothing, when the session
   * already has that event.
   */
  recordResumeCapTell(sessionId: string, to: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        const told = this.#db
          .query(
            `SELECT 1 AS found FROM events WHERE kind = 'session.resume-cap-told'
               AND json_extract(data, '$.session') = $id LIMIT 1`,
          )
          .get({ id: sessionId });
        if (told !== null) return false;
        this.addDevdMessage({
          kind: this.#isLeadAddress(to) ? "session-resume-cap-lead" : "session-resume-cap-em",
          type: "message",
          from: "poll",
          to,
          text,
        });
        this.appendEvent("session.resume-cap-told", { session: sessionId, to });
        return true;
      })
      .immediate();
  }

  /**
   * Stores one `ask` to the lead that the session cannot resume because its worktree is
   * gone, and a `session.worktree-gone-told` event that remembers it. Returns false, and
   * stores nothing, when the session already has that event.
   */
  recordWorktreeGoneTell(sessionId: string, to: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        const told = this.#db
          .query(
            `SELECT 1 AS found FROM events WHERE kind = 'session.worktree-gone-told'
               AND json_extract(data, '$.session') = $id LIMIT 1`,
          )
          .get({ id: sessionId });
        if (told !== null) return false;
        this.addDevdMessage({
          kind: this.#isLeadAddress(to) ? "worktree-gone-lead" : "worktree-gone-em",
          type: "message",
          from: "poll",
          to,
          text,
        });
        this.appendEvent("session.worktree-gone-told", { session: sessionId, to });
        return true;
      })
      .immediate();
  }

  /** The prompt-nudge record of a session, or null when it has none. */
  promptNudge(sessionId: string): PromptNudge | null {
    const row = this.#db
      .query(
        "SELECT watermark, state, told, resend_skipped, typed FROM prompt_nudges WHERE session_id = $id",
      )
      .get({ id: sessionId });
    if (row === null) return null;
    const r = z
      .strictObject({
        watermark: z.string().nullable(),
        state: z.enum(["none", "escaped", "resent"]),
        told: z.number(),
        resend_skipped: z.number(),
        typed: z.number(),
      })
      .parse(row);
    return {
      watermark: r.watermark,
      state: r.state,
      told: r.told === 1,
      resendSkipped: r.resend_skipped === 1,
      typed: r.typed === 1,
    };
  }

  /** Stores the prompt-nudge record of a session, replacing any earlier one. */
  savePromptNudge(sessionId: string, n: PromptNudge): void {
    this.#db
      .query(
        `INSERT INTO prompt_nudges (session_id, watermark, state, told, resend_skipped, typed)
         VALUES ($id, $watermark, $state, $told, $skipped, $typed)
         ON CONFLICT (session_id) DO UPDATE SET watermark = $watermark, state = $state,
           told = $told, resend_skipped = $skipped, typed = $typed`,
      )
      .run({
        id: sessionId,
        watermark: n.watermark,
        state: n.state,
        told: n.told ? 1 : 0,
        skipped: n.resendSkipped ? 1 : 0,
        typed: n.typed ? 1 : 0,
      });
  }

  /**
   * The pointers pushed for messages to either address, oldest first: the time of each and the id
   * of the message it names. A pointer is a receipt for the one message it names. It is not an ack
   * or an answer, so an unacked message stays pending whatever pointers were pushed.
   */
  pointers(addrs: readonly string[]): { at: number; message: number }[] {
    // Two steps, with the pointer index named: the planner otherwise reads every pointer event
    // for each call, and recovery calls this once for each session ever started.
    const ids = this.#db
      .query("SELECT id FROM messages WHERE to_addr IN (SELECT value FROM json_each($addrs))")
      .all({ addrs: JSON.stringify(this.#withOwner(addrs)) })
      .map((r) => MESSAGE_ID_ROW.parse(r).id);
    if (ids.length === 0) return [];
    const rows = this.#db
      .query(
        `SELECT e.at AS at, json_extract(e.data, '$.message') AS message
       FROM events e INDEXED BY events_pointer_message
       WHERE e.kind = 'message.pointer-pushed' AND json_valid(e.data)
       AND json_type(e.data, '$.message') IN ('integer', 'real')
       AND json_extract(e.data, '$.message') IN (SELECT value FROM json_each($ids))
       ORDER BY e.at, e.id`,
      )
      .all({ ids: JSON.stringify(ids) });
    return rows.map((r) => POINTER_ROW.parse(r));
  }

  /** The most recent automatic pointer for this session that can still be retried. */
  latestAutomaticPointer(
    session: string,
    messages: readonly number[],
  ): { message: number; text: string } | undefined {
    const row = this.#db
      .query(
        `SELECT json_extract(data, '$.message') AS message,
          json_extract(data, '$.pointer') AS text
        FROM events INDEXED BY events_pointer_message
        WHERE kind = 'message.pointer-pushed' AND json_valid(data)
          AND json_type(data, '$.message') IN ('integer', 'real')
          AND json_extract(data, '$.message') IN (SELECT value FROM json_each($messages))
          AND json_extract(data, '$.session') = $session
        ORDER BY at DESC, id DESC LIMIT 1`,
      )
      .get({ session, messages: JSON.stringify(messages) });
    const parsed = AUTOMATIC_POINTER_ROW.safeParse(row);
    return parsed.success ? parsed.data : undefined;
  }

  /** The first answer to the ask `id` (a message whose `reply_to` is `id`), or null. */
  firstReplyTo(id: number): { readonly id: number; readonly at: number } | null {
    const row = this.#db
      .query("SELECT id, created_at FROM messages WHERE reply_to = $id ORDER BY id LIMIT 1")
      .get({ id });
    if (row === null) return null;
    const r = z.object({ id: z.number(), created_at: z.number() }).parse(row);
    return { id: r.id, at: r.created_at };
  }

  /** Whether the owner has answered the message `id`: a message from the owner whose `reply_to` is `id`. */
  ownerAnswered(id: number): boolean {
    return (
      this.#db
        .query("SELECT 1 FROM messages WHERE reply_to = $id AND from_addr = 'owner' LIMIT 1")
        .get({ id }) !== null
    );
  }

  /** Whether `id` has an answer (a message whose `reply_to` is `id`) and has had a pointer sent. */
  isAnsweredAndPointed(id: number): boolean {
    const answered = this.#db
      .query("SELECT 1 FROM messages WHERE reply_to = $id LIMIT 1")
      .get({ id });
    if (answered === null) return false;
    const pointed = this.#db
      .query(
        `SELECT 1 FROM events e WHERE e.kind = 'message.pointer-pushed'
         AND json_valid(e.data) AND json_type(e.data, '$.message') IN ('integer', 'real')
         AND json_extract(e.data, '$.message') = $id LIMIT 1`,
      )
      .get({ id });
    return pointed !== null;
  }

  /**
   * Every message not yet acked that `pendingMessages` still delivers, oldest first. An expired
   * message reaches no session, so no session can ack it.
   */
  unackedMessages(): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT m.* FROM messages m WHERE m.acked_at IS NULL AND ${LIVE_MESSAGE_SQL} ORDER BY m.id`,
      )
      .all({ cutoff: this.#clock.now() - TELL_TTL_MS });
    return rows.map((row) => parseMessageRow(row));
  }

  /** Deletes the prompt-nudge record of a session. */
  clearPromptNudge(sessionId: string): void {
    this.#db.query("DELETE FROM prompt_nudges WHERE session_id = $id").run({ id: sessionId });
  }

  /**
   * Records a wake of a live session: one `wake_log` row, and for each message in
   * `messageIds` the time of this wake unless an earlier wake already delivered it. The
   * first time is never replaced, so the unread-message deadline runs from the first wake.
   */
  recordWake(sessionId: string, messageIds: readonly number[]): void {
    this.#db
      .transaction(() => {
        const at = this.#clock.now();
        this.#db
          .query("INSERT INTO wake_log (session_id, woken_at) VALUES ($id, $at)")
          .run({ id: sessionId, at });
        for (const message of messageIds)
          this.#db
            .query(
              `INSERT OR IGNORE INTO message_wakes (message_id, session_id, woken_at)
             VALUES ($message, $id, $at)`,
            )
            .run({ message, id: sessionId, at });
      })
      .immediate();
  }

  /** The time of the session's latest wake; null when it has none on record. */
  lastWakeAt(sessionId: string): number | null {
    const row = this.#db
      .query("SELECT MAX(woken_at) AS at FROM wake_log WHERE session_id = $id")
      .get({ id: sessionId });
    return z.strictObject({ at: epochMs }).parse(row).at;
  }

  /** How many wakes the session has had after `since` (exclusive). */
  wakesAfter(sessionId: string, since: number): number {
    const row = this.#db
      .query("SELECT COUNT(*) AS n FROM wake_log WHERE session_id = $id AND woken_at > $since")
      .get({ id: sessionId, since });
    return z.strictObject({ n: z.number() }).parse(row).n;
  }

  /** When the session was told it is at the wake cap; null when it is not capped. */
  wakeCappedAt(sessionId: string): number | null {
    const row = this.#db
      .query("SELECT capped_at AS at FROM wake_caps WHERE session_id = $id")
      .get({ id: sessionId });
    return row === null ? null : z.strictObject({ at: z.number() }).parse(row).at;
  }

  /**
   * Marks the session as at the wake cap and stores one `tell` about it. Returns false, and
   * stores nothing, when the session is already marked.
   */
  recordWakeCap(sessionId: string, to: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        if (this.wakeCappedAt(sessionId) !== null) return false;
        this.#db
          .query("INSERT INTO wake_caps (session_id, capped_at) VALUES ($id, $at)")
          .run({ id: sessionId, at: this.#clock.now() });
        this.addDevdMessage({
          kind: this.#isLeadAddress(to) ? "wake-capped-lead" : "wake-capped-em",
          type: "message",
          from: "poll",
          to,
          text,
        });
        return true;
      })
      .immediate();
  }

  /** Lifts the wake cap: deletes the cap mark only. The wake log stays, so the limits still count. */
  liftWakeCap(sessionId: string): void {
    this.#db.query("DELETE FROM wake_caps WHERE session_id = $id").run({ id: sessionId });
  }

  /** True when a message to any of `addrs` was acked at or after `since`. */
  hasAckSince(addrs: readonly string[], since: number): boolean {
    const row = this.#db
      .query(
        `SELECT 1 AS found FROM messages
          WHERE acked_at >= $since AND to_addr IN (SELECT value FROM json_each($a)) LIMIT 1`,
      )
      .get({ since, a: JSON.stringify(this.#withOwner(addrs)) });
    return row !== null;
  }

  /**
   * The messages first delivered by a wake at or before `wokenBy` whose unread-message tell
   * has not been sent, with the session they were delivered to. A message that has since
   * been acked needs no tell: its row is deleted here and not returned.
   */
  unreadAfterWake(
    wokenBy: number,
  ): { message: MessageRow; session_id: string; woken_at: number }[] {
    return this.#db
      .transaction(() => {
        this.#db
          .query(
            `DELETE FROM message_wakes WHERE told_at IS NULL AND message_id IN
               (SELECT id FROM messages WHERE acked_at IS NOT NULL)`,
          )
          .run();
        const rows = this.#db
          .query(
            `SELECT message_id, session_id, woken_at FROM message_wakes
              WHERE told_at IS NULL AND woken_at <= $by ORDER BY message_id`,
          )
          .all({ by: wokenBy });
        return z
          .array(
            z.strictObject({
              message_id: z.number(),
              session_id: z.string(),
              woken_at: z.number(),
            }),
          )
          .parse(rows)
          .flatMap((r) => {
            const message = this.getMessage(r.message_id);
            return message === null
              ? []
              : [{ message, session_id: r.session_id, woken_at: r.woken_at }];
          });
      })
      .immediate();
  }

  /**
   * Stores one `tell` that a woken session has not read the messages, and marks each as
   * told. Returns false, and stores nothing, when every one was told before.
   */
  recordUnreadTell(messageIds: readonly number[], to: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        let changed = 0;
        for (const id of messageIds)
          changed += this.#db
            .query(
              "UPDATE message_wakes SET told_at = $at WHERE message_id = $id AND told_at IS NULL",
            )
            .run({ id, at: this.#clock.now() }).changes;
        if (changed === 0) return false;
        this.addDevdMessage({
          kind: this.#isLeadAddress(to) ? "unread-after-wake-lead" : "unread-after-wake-em",
          type: "message",
          from: "poll",
          to,
          text,
        });
        return true;
      })
      .immediate();
  }

  /** What the pane check last did for the session; null when it never read a pane. */
  paneCheck(sessionId: string): { paneHash: string; reportedAt: number | null } | null {
    const row = this.#db
      .query("SELECT pane_hash, reported_at FROM pane_checks WHERE session_id = $id")
      .get({ id: sessionId });
    if (row === null) return null;
    const r = z
      .strictObject({ pane_hash: z.string(), reported_at: z.number().int().nullable() })
      .parse(row);
    return { paneHash: r.pane_hash, reportedAt: r.reported_at };
  }

  /**
   * Remembers the pane the check judged. A report time of null keeps the time of the last
   * report, if any.
   */
  recordPaneCheck(sessionId: string, paneHash: string, reportedAt: number | null): void {
    this.#db
      .query(
        `INSERT INTO pane_checks (session_id, pane_hash, reported_at)
         VALUES ($id, $hash, $at)
         ON CONFLICT (session_id) DO UPDATE SET
           pane_hash = $hash, reported_at = COALESCE($at, reported_at)`,
      )
      .run({ id: sessionId, hash: paneHash, at: reportedAt });
  }

  /** Counts one model call for `day` unless `cap` calls were made; false at the cap. */
  takePaneCheckCall(day: string, cap: number): boolean {
    return this.#db
      .transaction((): boolean => {
        const row = this.#db
          .query("SELECT calls FROM pane_check_calls WHERE day = $day")
          .get({ day });
        const calls = row === null ? 0 : z.strictObject({ calls: z.number() }).parse(row).calls;
        if (calls >= cap) return false;
        this.#db
          .query(
            `INSERT INTO pane_check_calls (day, calls) VALUES ($day, 1)
             ON CONFLICT (day) DO UPDATE SET calls = calls + 1`,
          )
          .run({ day });
        return true;
      })
      .immediate();
  }

  /** The ask kinds the ask worker answers (`config.ask_worker.kinds`); the poll answerer leaves them. */
  #workerKinds: ReadonlySet<string> = new Set();

  /** Sets the kinds of the ask worker. Each pass sets them from the live config; empty: none. */
  setAskWorkerKinds(kinds: readonly string[]): void {
    this.#workerKinds = new Set(kinds);
  }

  /**
   * The ids of the asks the poll answerer may answer for `recipient` (`em`, `ops` or `tl:<p>`),
   * oldest first, at most `limit` (an integer from 0 to 100). Throws for any other input.
   */
  answerableAsks(recipient: string, limit: number): number[] {
    answererRecipient(recipient);
    if (!Number.isInteger(limit) || limit < 0 || limit > 100) {
      throw new RangeError(`limit must be an integer from 0 to 100, not ${limit}`);
    }
    return this.#db
      .transaction((): number[] => this.#eligibleAsks(recipient, null, limit))
      .immediate();
  }

  /**
   * Chooses the eligible ones among `askIds` (at most the 10 oldest), counts one answerer
   * call for `day` and records an `answerer.batch` event, all in one transaction. Returns
   * the ids kept; null, with no change, when none is eligible or `cap` calls were made.
   */
  claimAnswerBatch(
    recipient: string,
    askIds: readonly number[],
    day: string,
    cap: number,
  ): number[] | null {
    answererRecipient(recipient);
    const wanted = [...new Set(askIds)];
    return this.#db
      .transaction((): number[] | null => {
        const kept = this.#eligibleAsks(recipient, wanted, ANSWER_BATCH_MAX);
        if (kept.length === 0) return null;
        const row = this.#db
          .query("SELECT calls FROM answerer_calls WHERE day = $day")
          .get({ day });
        const calls = row === null ? 0 : z.strictObject({ calls: z.number() }).parse(row).calls;
        if (calls >= cap) return null;
        this.#db
          .query(
            `INSERT INTO answerer_calls (day, calls) VALUES ($day, 1)
             ON CONFLICT (day) DO UPDATE SET calls = calls + 1`,
          )
          .run({ day });
        this.appendEvent("answerer.batch", { recipient, ask_ids: kept });
        return kept;
      })
      .immediate();
  }

  /**
   * Stores the answerer's reply to the claimed ask `askId` as a message from
   * `auto:<recipient>` to the asker, with its `answerer.reply` event, in one transaction.
   * The follow-up line names the reply's own id, so the text is set after the insert.
   * Throws for a `recipient` that is not `em`, `ops` or `tl:<project>`. Returns the reply id; null,
   * with no change, when the ask is unknown or fails a check.
   */
  storeAutoReply(askId: number, recipient: string, answer: string, quote: string): number | null {
    answererRecipient(recipient);
    // BEGIN IMMEDIATE is the first statement, so every check runs under the write lock.
    this.#db.run("BEGIN IMMEDIATE");
    try {
      const row = this.#db.query("SELECT * FROM messages WHERE id = $id").get({ id: askId });
      const ask = row === null ? null : parseMessageRow(row);
      const claimed = this.eventsOfKind("answerer.batch").some((e) => {
        const d = z.object({ recipient: z.string(), ask_ids: z.array(z.number()) }).parse(e.data);
        return d.recipient === recipient && d.ask_ids.includes(askId);
      });
      if (
        ask === null ||
        ask.type !== "ask" ||
        ask.reply_to !== null ||
        ask.to_addr !== recipient ||
        ask.acked_at !== null ||
        (ask.ask_kind != null && this.#workerKinds.has(ask.ask_kind)) ||
        !claimed ||
        this.hasAutoReply(askId)
      ) {
        this.#db.run("ROLLBACK");
        return null;
      }
      const id = this.#withId("messages", (newId) => {
        this.#db
          .query(
            `INSERT INTO messages (id, type, from_addr, to_addr, text, reply_to, created_at, message_kind)
             VALUES ($id, 'message', $from, $to, '', $askId, $at, $messageKind)`,
          )
          .run({
            id: newId,
            from: `auto:${recipient}`,
            to: ask.from_addr,
            askId,
            at: this.#clock.now(),
            messageKind: MessageKind.parse("ask-auto-answered"),
          });
        return newId;
      });
      const text =
        `${answer}\n\nDecision: ${quote}\n\n` +
        `If this does not settle it, run ` +
        `\`devd ask ${recipient} "<why not>" --reply-to ${id}\`; ${recipient} reads it.`;
      this.#db.query("UPDATE messages SET text = $text WHERE id = $id").run({ text, id });
      this.appendEvent("answerer.reply", { ask_id: askId, recipient, quote });
      this.#db.run("COMMIT");
      return id;
    } catch (e) {
      // A failed COMMIT may already have ended the transaction; the error to report is `e`.
      try {
        this.#db.run("ROLLBACK");
      } catch {}
      throw e;
    }
  }

  /**
   * Claims the oldest open typed ask of `kind` (or the ask `only`) for `worker`: sets the lease,
   * adds 1 to `attempts`, in one immediate transaction. An ask with a live lease, one that is
   * answered, applied, closed or expired, and one with no kind is not offered. An ask whose
   * lease ended and whose `attempts` reached `ASK_WORKER_ATTEMPTS` stays open and is left alone;
   * one `ask.worker-gave-up` event is stored for it. `after_event` is the newest event id at the
   * claim: the apply reads what happened after it.
   */
  claimAsk(
    kind: string,
    worker: string,
    leaseMs: number,
    only?: number,
  ): {
    id: number;
    attempts: number;
    from_addr: string;
    text: string;
    card_id: string | null;
    after_event: number;
  } | null {
    return this.#db
      .transaction(() => {
        const now = this.#clock.now();
        const rows = this.#db
          .query(
            `SELECT id, from_addr, text, card_id, attempts, lease_until FROM messages
             WHERE type = 'ask' AND ask_kind = $askKind AND applied_at IS NULL AND closed_at IS NULL
               AND ($only IS NULL OR id = $only)
               AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = messages.id)
             ORDER BY id`,
          )
          .all({ askKind: kind, only: only ?? null });
        const asks = z
          .array(
            z.strictObject({
              id: z.number(),
              from_addr: z.string(),
              text: z.string(),
              card_id: z.string().nullable(),
              attempts: z.number(),
              lease_until: z.number().nullable(),
            }),
          )
          .parse(rows);
        for (const a of asks) {
          if (!this.#workerMayTake(a, kind, now)) continue;
          const attempts = a.attempts + 1;
          this.#db
            .query(
              "UPDATE messages SET lease_owner = $worker, lease_until = $until, attempts = $attempts WHERE id = $id",
            )
            .run({ worker, until: now + leaseMs, attempts, id: a.id });
          const last = this.#db.query("SELECT MAX(id) AS id FROM events").get();
          return {
            id: a.id,
            attempts,
            from_addr: a.from_addr,
            text: a.text,
            card_id: a.card_id,
            after_event: z.object({ id: z.number().nullable() }).parse(last).id ?? 0,
          };
        }
        return null;
      })
      .immediate();
  }

  /** False for an ask with a live lease, one already judged, or one at the attempt cap (stored once). */
  #workerMayTake(
    a: { id: number; attempts: number; lease_until: number | null },
    kind: string,
    now: number,
  ): boolean {
    if (a.lease_until !== null && a.lease_until > now) return false;
    // A settled outcome (no decision, or a quote not in the decisions) is not asked again.
    if (this.#workerDeclined(a.id)) return false;
    if (a.attempts < ASK_WORKER_ATTEMPTS) return true;
    if (!this.eventExists("ask.worker-gave-up", { ask: a.id }))
      this.appendEvent("ask.worker-gave-up", { ask: a.id, kind, attempts: a.attempts });
    return false;
  }

  /** True when a worker already judged the ask and found no decision that settles it. */
  #workerDeclined(id: number): boolean {
    return DECLINED_REASONS.some((reason) =>
      this.eventExists("ask.apply-skipped", { ask: id, reason }),
    );
  }

  /** Ends the lease of the ask when `worker` still holds it; `attempts` stays. */
  releaseAsk(id: number, worker: string): void {
    this.#db
      .query(
        "UPDATE messages SET lease_owner = NULL, lease_until = NULL WHERE id = $id AND lease_owner = $worker",
      )
      .run({ id, worker });
  }

  /**
   * Applies the answer of `worker` to the ask it claimed, in one immediate transaction that
   * reads the live state first: the ask is still open, the lease is still the worker's and, for
   * an ask that names a card, no `card.moved` event to `done` or `canceled` for it is newer than
   * `afterEvent`. Then it stores the reply from `auto:<to>` and sets `applied_at`. Otherwise it
   * stores one `ask.apply-skipped` event with the reason, ends the lease when it is still the
   * worker's, and returns the reason.
   */
  applyAskReply(
    id: number,
    worker: string,
    afterEvent: number,
    answer: string,
    quote: string,
  ): { reply: number } | { skipped: string } {
    return this.#db
      .transaction((): { reply: number } | { skipped: string } => {
        const ask = this.getMessage(id);
        const reason = this.#applyBlock(ask, worker, afterEvent);
        if (ask === null || reason !== null) {
          this.appendEvent("ask.apply-skipped", { ask: id, worker, reason: reason ?? "" });
          if (ask?.lease_owner === worker) this.releaseAsk(id, worker);
          return { skipped: reason ?? "" };
        }
        const res = this.#db
          .query(
            `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at, message_kind)
             VALUES ('message', $from, $to, '', $askId, $at, $messageKind)`,
          )
          .run({
            from: `auto:${ask.to_addr}`,
            to: ask.from_addr,
            askId: id,
            at: this.#clock.now(),
            messageKind: MessageKind.parse("ask-auto-answered"),
          });
        const reply = Number(res.lastInsertRowid);
        this.#db
          .query("UPDATE messages SET text = $text WHERE id = $id")
          .run({ text: `${answer}\n\nDecision: ${quote}`, id: reply });
        this.#db
          .query("UPDATE messages SET applied_at = $at WHERE id = $id")
          .run({ at: this.#clock.now(), id });
        this.appendEvent("answerer.reply", { ask_id: id, recipient: ask.to_addr, quote });
        return { reply };
      })
      .immediate();
  }

  /** Why the live state of `ask` forbids the worker's apply; null when it allows it. */
  #applyBlock(ask: MessageRow | null, worker: string, afterEvent: number): string | null {
    if (ask === null || ask.type !== "ask") return "the ask is gone";
    if (ask.applied_at != null || ask.closed_at != null || this.hasReplyRow(ask.id))
      return "the ask is no longer open";
    if (ask.lease_owner !== worker) return "another worker holds the lease";
    if (ask.card_id != null && this.#cardEndedAfter(ask.card_id, afterEvent))
      return "the card was moved to done or canceled";
    return null;
  }

  /** True when a `card.moved` event newer than `afterEvent` moved `card` to done or canceled. */
  #cardEndedAfter(card: string, afterEvent: number): boolean {
    const rows = this.#db
      .query("SELECT data FROM events WHERE kind = 'card.moved' AND id > $after")
      .all({ after: afterEvent });
    return rows.some((r) => {
      const d = z
        .object({ card: z.string().optional(), state: z.string().optional() })
        .parse(JSON.parse(z.strictObject({ data: z.string() }).parse(r).data));
      return d.card === card && (d.state === "done" || d.state === "canceled");
    });
  }

  /** Stores the `ask.call` event of one model call of an ask worker. */
  recordAskCall(call: AskCall): void {
    const data: Record<string, z.core.util.JSONType> = {};
    for (const [k, v] of Object.entries(call)) if (v !== undefined) data[k] = v;
    this.appendEvent("ask.call", data);
  }

  /**
   * The oldest ask the shadow answerer may take: open, not a reply, made in the 24 hours
   * before `now`, to `tl:<p>` for a project of `projects`, starting with the verifier line, and
   * named by no `answerer.shadow.claim` event. A live claim or auto reply does not exclude it.
   */
  nextShadowAsk(projects: readonly string[], now: number): ShadowAsk | null {
    return this.#db
      .transaction((): ShadowAsk | null => this.#shadowAsk(projects, now, null))
      .immediate();
  }

  #shadowAsk(projects: readonly string[], now: number, only: number | null): ShadowAsk | null {
    if (projects.length === 0) return null;
    const claimed = new Set<number>();
    for (const e of this.#db
      .query("SELECT data FROM events WHERE kind = 'answerer.shadow.claim'")
      .all()) {
      const data = z.strictObject({ data: z.string() }).parse(e).data;
      claimed.add(z.object({ ask_id: z.number() }).parse(JSON.parse(data)).ask_id);
    }
    const marks = projects.map((_, i) => `$p${i}`).join(", ");
    const params: Record<string, string | number> = { since: now - SHADOW_WINDOW_MS };
    projects.forEach((p, i) => {
      params[`p${i}`] = `tl:${p}`;
    });
    const rows = this.#db
      .query(
        `SELECT id, from_addr, to_addr, text FROM messages
         WHERE type = 'ask' AND closed_at IS NULL AND reply_to IS NULL
           AND created_at >= $since AND to_addr IN (${marks})
         ORDER BY id`,
      )
      .all(params);
    const asks = z
      .array(
        z.strictObject({
          id: z.number(),
          from_addr: z.string(),
          to_addr: z.string(),
          text: z.string(),
        }),
      )
      .parse(rows);
    for (const a of asks) {
      if (claimed.has(a.id) || (only !== null && a.id !== only)) continue;
      const m = CANNOT_CHECK_LINE.exec(a.text);
      if (m === null) continue;
      return {
        id: a.id,
        from: a.from_addr,
        recipient: a.to_addr,
        text: a.text,
        card: m[1] ?? "",
        criterion: m[2] ?? "",
        missing: (m[3] ?? "").trim(),
      };
    }
    return null;
  }

  /**
   * Claims the ask for the shadow answerer: in one immediate transaction it checks again that
   * the ask still meets the shadow rule, that no claim names it and that fewer than `cap`
   * claims exist for the UTC day of `now`, then appends `answerer.shadow.claim`. Returns the
   * ask, or null with no change.
   */
  claimShadowAsk(
    askId: number,
    projects: readonly string[],
    now: number,
    cap: number,
  ): ShadowAsk | null {
    return this.#db
      .transaction((): ShadowAsk | null => {
        const ask = this.#shadowAsk(projects, now, askId);
        if (ask === null) return null;
        const start = now - (((now % DAY_MS) + DAY_MS) % DAY_MS);
        const row = this.#db
          .query(
            `SELECT COUNT(*) AS n FROM events
             WHERE kind = 'answerer.shadow.claim' AND at >= $start AND at < $end`,
          )
          .get({ start, end: start + DAY_MS });
        if (z.strictObject({ n: z.number() }).parse(row).n >= cap) return null;
        this.appendEvent("answerer.shadow.claim", { ask_id: ask.id, recipient: ask.recipient });
        return ask;
      })
      .immediate();
  }

  /** The connections that hold a saved text of the card. */
  cardTextConnections(card: string): string[] {
    const rows = this.#db
      .query("SELECT connection FROM card_texts WHERE card_id = $card ORDER BY connection")
      .all({ card });
    return z
      .array(z.strictObject({ connection: z.string() }))
      .parse(rows)
      .map((r) => r.connection);
  }

  /**
   * Pending, open asks to `recipient` with no `reply_to`, of at most 4,000
   * characters, that no `answerer.batch` event names. Oldest first. `only` limits the ids.
   */
  #eligibleAsks(recipient: string, only: readonly number[] | null, limit: number): number[] {
    const claimed = new Set<number>();
    for (const e of this.#db.query("SELECT data FROM events WHERE kind = 'answerer.batch'").all()) {
      const data = z.strictObject({ data: z.string() }).parse(e).data;
      const ids = z.object({ ask_ids: z.array(z.number()) }).parse(JSON.parse(data)).ask_ids;
      for (const id of ids) claimed.add(id);
    }
    const rows = this.#db
      .query(
        `SELECT a.id, a.text FROM messages a
         WHERE a.type = 'ask' AND a.to_addr = $to AND a.acked_at IS NULL
           AND a.reply_to IS NULL AND a.closed_at IS NULL
           AND (a.ask_kind IS NULL OR a.ask_kind NOT IN (SELECT value FROM json_each($workerKinds)))
           AND NOT EXISTS (
             SELECT 1 FROM messages r
             WHERE r.id > a.id AND r.to_addr = a.from_addr
               AND (r.from_addr = a.to_addr OR r.from_addr = 'auto:' || a.to_addr))
         ORDER BY a.id`,
      )
      .all({ to: recipient, workerKinds: JSON.stringify([...this.#workerKinds]) });
    const asks = z.array(z.strictObject({ id: z.number(), text: z.string() })).parse(rows);
    const reasons = this.#askReasons(asks.map((a) => a.id));
    const out: number[] = [];
    const filter = only === null ? null : new Set(only);
    for (const { id, text } of asks) {
      if (reasons.get(id) !== null) continue;
      // SQL length() stops at a NUL, so the length is counted here, in characters.
      if ([...text].length > ANSWER_TEXT_MAX) continue;
      if (claimed.has(id) || (filter !== null && !filter.has(id))) continue;
      if (out.length >= limit) break;
      out.push(id);
    }
    return out;
  }

  /** The stall record of a session in the tick audit; null before its first pane read. */
  auditStall(sessionId: string): AuditStall | null {
    const row = this.#db
      .query(
        "SELECT pane_hash, since, read_failed, busy_at FROM audit_stalls WHERE session_id = $id",
      )
      .get({ id: sessionId });
    if (row === null) return null;
    const r = z
      .strictObject({
        pane_hash: z.string(),
        since: z.number().int(),
        read_failed: z.number().int(),
        busy_at: z.number().int().nullable(),
      })
      .parse(row);
    return {
      paneHash: r.pane_hash,
      since: r.since,
      readFailed: r.read_failed === 1,
      busyAt: r.busy_at,
    };
  }

  /**
   * The ids of the sessions in a stuck period: the newest of their `tick.session-stuck` and
   * `tick.session-recovered` events is the stuck one. The VM idle stop does not count them.
   */
  stuckSessionIds(): Set<string> {
    const open = new Set<string>();
    for (const e of this.eventsOfKind("tick.session-stuck", "tick.session-recovered")) {
      const id = e.data.session;
      if (typeof id !== "string") continue;
      if (e.kind === "tick.session-stuck") open.add(id);
      else open.delete(id);
    }
    return open;
  }

  /** Stores the stall record of a session. */
  saveAuditStall(sessionId: string, rec: AuditStall): void {
    this.#db
      .query(
        `INSERT INTO audit_stalls (session_id, pane_hash, since, read_failed, busy_at)
         VALUES ($id, $hash, $since, $failed, $busy)
         ON CONFLICT (session_id) DO UPDATE SET
           pane_hash = $hash, since = $since, read_failed = $failed, busy_at = $busy`,
      )
      .run({
        id: sessionId,
        hash: rec.paneHash,
        since: rec.since,
        failed: rec.readFailed ? 1 : 0,
        busy: rec.busyAt,
      });
  }

  /** Deletes the stall record of every session not in `keep`. */
  forgetAuditStalls(keep: readonly string[]): void {
    const kept = new Set(keep);
    for (const r of this.#db.query("SELECT session_id FROM audit_stalls").all()) {
      const id = z.strictObject({ session_id: z.string() }).parse(r).session_id;
      if (!kept.has(id))
        this.#db.query("DELETE FROM audit_stalls WHERE session_id = $id").run({ id });
    }
  }

  /** The last delivered wake of an audit finding key; null when none stands. */
  auditSent(key: string): { sentHash: string; sentAt: number } | null {
    const row = this.#db
      .query("SELECT sent_hash, sent_at FROM audit_sent WHERE key = $key")
      .get({ key });
    if (row === null) return null;
    const r = z.strictObject({ sent_hash: z.string(), sent_at: z.number().int() }).parse(row);
    return { sentHash: r.sent_hash, sentAt: r.sent_at };
  }

  /** Records a delivered wake of an audit finding key. */
  saveAuditSent(key: string, sentHash: string, sentAt: number): void {
    this.#db
      .query(
        `INSERT INTO audit_sent (key, sent_hash, sent_at) VALUES ($key, $hash, $at)
         ON CONFLICT (key) DO UPDATE SET sent_hash = $hash, sent_at = $at`,
      )
      .run({ key, hash: sentHash, at: sentAt });
  }

  /** Deletes the sent record of every audit finding key not in `keep`; returns the keys deleted. */
  forgetAuditSent(keep: readonly string[]): string[] {
    const kept = new Set(keep);
    const gone: string[] = [];
    for (const r of this.#db.query("SELECT key FROM audit_sent").all()) {
      const key = z.strictObject({ key: z.string() }).parse(r).key;
      if (kept.has(key)) continue;
      this.#db.query("DELETE FROM audit_sent WHERE key = $key").run({ key });
      gone.push(key);
    }
    return gone;
  }

  /** The last triage call started for a session: its pane hash and, once it ended, its verdict. */
  triageRecord(sessionId: string): {
    hash: string;
    state: "working" | "asking" | "stuck" | "unsure" | null;
    reason: string;
  } | null {
    const row = this.#db
      .query("SELECT hash, state, reason FROM triage_hashes WHERE session_id = $id")
      .get({ id: sessionId });
    if (row === null) return null;
    return z
      .strictObject({
        hash: z.string(),
        state: z.enum(["working", "asking", "stuck", "unsure"]).nullable(),
        reason: z.string(),
      })
      .parse(row);
  }

  /** Stores the verdict of the triage call started for `hash`; a later hash is left alone. */
  saveTriageVerdict(
    sessionId: string,
    hash: string,
    state: "working" | "asking" | "stuck" | "unsure",
    reason: string,
  ): void {
    this.#db
      .query(
        "UPDATE triage_hashes SET state = $state, reason = $reason WHERE session_id = $id AND hash = $hash",
      )
      .run({ id: sessionId, hash, state, reason });
  }

  /**
   * Counts one triage call for `day` and stores each entry's hash as its session's triage hash,
   * with no verdict yet, in one transaction. Returns false, with no change, when `cap` calls were
   * already started that day. One batched call covers every entry, so the count rises by one.
   */
  startTriageBatch(
    entries: readonly { readonly session: string; readonly hash: string }[],
    day: string,
    cap: number,
  ): boolean {
    return this.#db
      .transaction((): boolean => {
        const row = this.#db.query("SELECT calls FROM triage_calls WHERE day = $day").get({ day });
        const calls = row === null ? 0 : z.strictObject({ calls: z.number() }).parse(row).calls;
        if (calls >= cap) return false;
        this.#db
          .query(
            `INSERT INTO triage_calls (day, calls) VALUES ($day, 1)
             ON CONFLICT (day) DO UPDATE SET calls = calls + 1`,
          )
          .run({ day });
        for (const e of entries)
          this.#db
            .query(
              `INSERT INTO triage_hashes (session_id, hash) VALUES ($id, $hash)
               ON CONFLICT (session_id) DO UPDATE SET hash = $hash, state = NULL, reason = ''`,
            )
            .run({ id: e.session, hash: e.hash });
        return true;
      })
      .immediate();
  }

  /** Deletes the triage hash of every session not in `keep`. */
  forgetTriage(keep: readonly string[]): void {
    const kept = new Set(keep);
    for (const r of this.#db.query("SELECT session_id FROM triage_hashes").all()) {
      const id = z.strictObject({ session_id: z.string() }).parse(r).session_id;
      if (!kept.has(id))
        this.#db.query("DELETE FROM triage_hashes WHERE session_id = $id").run({ id });
    }
  }

  /** Deletes the pane-check rows of every session not in `keep`. */
  forgetPaneChecks(keep: readonly string[]): void {
    const kept = new Set(keep);
    for (const r of this.#db.query("SELECT session_id FROM pane_checks").all()) {
      const id = z.strictObject({ session_id: z.string() }).parse(r).session_id;
      if (!kept.has(id))
        this.#db.query("DELETE FROM pane_checks WHERE session_id = $id").run({ id });
    }
  }

  /**
   * Stores a run manifest and its role text files in one transaction. Each file is kept by
   * the sha256 of its bytes; a file already stored stays as it is. A failure leaves no row.
   */
  recordRunManifest(row: RunManifestRow, files: Readonly<Record<string, string>>): void {
    const r = RunManifestRow.parse(row);
    this.#db
      .transaction(() => {
        this.#db
          .query(
            `INSERT INTO run_manifests (run_id, card_id, card_title, card_description,
             acceptance_criteria, base_sha, model, effort, first_message, devd_version, created_at)
           VALUES ($run_id, $card_id, $card_title, $card_description, $acceptance_criteria,
             $base_sha, $model, $effort, $first_message, $devd_version, $created_at)`,
          )
          .run(r);
        for (const [name, text] of Object.entries(files)) {
          const bytes = Buffer.from(text, "utf8");
          const sha256 = blobKey(bytes);
          this.#db
            .query("INSERT OR IGNORE INTO role_blobs (sha256, content) VALUES ($sha256, $content)")
            .run({ sha256, content: bytes });
          this.#db
            .query(
              "INSERT INTO run_manifest_blobs (run_id, name, sha256) VALUES ($run_id, $name, $sha256)",
            )
            .run({ run_id: r.run_id, name, sha256 });
        }
      })
      .immediate();
  }

  /** The manifest of one run, or null when there is none. */
  getRunManifest(runId: string): RunManifest | null {
    const row = this.#db.query("SELECT * FROM run_manifests WHERE run_id = $runId").get({ runId });
    return row === null ? null : this.#withBlobs(RunManifestRow.parse(row));
  }

  /** The manifests of a card, oldest first. */
  runManifestsOf(card: string): RunManifest[] {
    return this.#db
      .query("SELECT * FROM run_manifests WHERE card_id = $card ORDER BY created_at, rowid")
      .all({ card })
      .map((r) => this.#withBlobs(RunManifestRow.parse(r)));
  }

  #withBlobs(row: RunManifestRow): RunManifest {
    const keys = this.#db
      .query("SELECT name, sha256 FROM run_manifest_blobs WHERE run_id = $id ORDER BY name")
      .all({ id: row.run_id })
      .map((r) => z.strictObject({ name: z.string(), sha256: z.string() }).parse(r));
    return { ...row, blobs: Object.fromEntries(keys.map((k) => [k.name, k.sha256])) };
  }

  /** The text of a stored role file, or null when no blob has the key. */
  getRoleBlob(sha256: string): string | null {
    const row = this.#db
      .query("SELECT content FROM role_blobs WHERE sha256 = $sha256")
      .get({ sha256 });
    if (row === null) return null;
    return Buffer.from(
      z.strictObject({ content: z.instanceof(Uint8Array) }).parse(row).content,
    ).toString("utf8");
  }

  /**
   * Whether the run can be replayed: it has a manifest, and every blob it names is stored
   * with bytes that hash to its key. A run with no manifest is not replayable.
   */
  isReplayable(runId: string): boolean {
    const manifest = this.getRunManifest(runId);
    if (manifest === null) return false;
    return Object.values(manifest.blobs).every((key) => {
      const row = this.#db.query("SELECT content FROM role_blobs WHERE sha256 = $key").get({ key });
      if (row === null) return false;
      const { content } = z.strictObject({ content: z.instanceof(Uint8Array) }).parse(row);
      return blobKey(content) === key;
    });
  }

  /** Whether the card's newest run is replayable; false when the card has no manifest. */
  isCardReplayable(card: string): boolean {
    const newest = this.runManifestsOf(card).at(-1);
    return newest !== undefined && this.isReplayable(newest.run_id);
  }

  /**
   * The replayable manifests of cards that landed: the manifest, the card class, the landing
   * time and the text of each blob by name. A card with no class or no merge time is left out.
   */
  replayCandidates(): ReplayCandidate[] {
    const rows = this.#db
      .query(
        `SELECT m.run_id AS run_id, c.card_class AS card_class, c.merge_time AS merge_time
         FROM run_manifests m JOIN cards c ON c.card_id = m.card_id
         WHERE c.merge_time IS NOT NULL AND c.card_class IS NOT NULL
         ORDER BY m.rowid`,
      )
      .all()
      .map((r) =>
        z
          .strictObject({ run_id: z.string(), card_class: z.string(), merge_time: z.number() })
          .parse(r),
      );
    const out: ReplayCandidate[] = [];
    for (const r of rows) {
      const manifest = this.getRunManifest(r.run_id);
      if (manifest === null) continue;
      const blobs: Record<string, { sha256: string; content: string }> = {};
      let whole = true;
      for (const [name, sha256] of Object.entries(manifest.blobs)) {
        const content = this.getRoleBlob(sha256);
        if (content === null || blobKey(content) !== sha256) whole = false;
        else blobs[name] = { sha256, content };
      }
      if (whole) out.push({ manifest, card_class: r.card_class, landed_at: r.merge_time, blobs });
    }
    return out;
  }

  /** The hash of the message devd gave session `name` that the hook has not seen; null if none. */
  getFirstPrompt(name: string): string | null {
    const row = this.#db.query("SELECT sha FROM first_prompts WHERE name = $name").get({ name });
    return row === null ? null : z.strictObject({ sha: z.string() }).parse(row).sha;
  }

  /** The context an owner prompt of the session answers, by the rules of `recordOwnerPrompt`. */
  #ownerPromptContext(
    sessionId: string,
    extra: readonly string[] = [],
  ): {
    readonly label: string;
    readonly ref: number | null;
    readonly text: string;
  } {
    const session = this.#liveSession(sessionId);
    const addrs = [...new Set([sessionId, ...(session === null ? [] : [session.name]), ...extra])];
    const marks = addrs.map((_, i) => `$a${i}`).join(", ");
    const params = Object.fromEntries(addrs.map((a, i) => [`a${i}`, a]));
    const maxRow = this.#db.query("SELECT COALESCE(MAX(id), 0) AS m FROM messages").get();
    const m = z.strictObject({ m: z.number().int() }).parse(maxRow).m;
    const Msg = z.strictObject({
      id: z.number().int(),
      type: z.string(),
      reply_to: z.number().int().nullable(),
      text: z.string(),
    });
    const mine = `(from_addr IN (${marks}) OR to_addr IN (${marks}))`;
    const ask = this.#db
      .query(
        `SELECT id, type, reply_to, text FROM messages a
         WHERE a.type = 'ask' AND a.id <= $m AND ${mine}
           AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = a.id AND r.id <= $m)
         ORDER BY a.id DESC LIMIT 1`,
      )
      .get({ ...params, m });
    const newest = this.#db
      .query(
        `SELECT id, type, reply_to, text FROM messages
         WHERE id <= $m AND ${mine} ORDER BY id DESC LIMIT 1`,
      )
      .get({ ...params, m });
    let context: { label: string; ref: number | null; text: string } = {
      label: "none",
      ref: null,
      text: "",
    };
    const found = ask ?? newest;
    if (found !== null) {
      const msg = Msg.parse(found);
      const kind = msg.type === "ask" ? "ask" : msg.reply_to === null ? "tell" : "answer";
      context = { label: kind, ref: msg.id, text: msg.text };
    } else {
      const ev = this.#db
        .query(
          `SELECT id, kind FROM events
           WHERE kind <> 'owner_prompt' AND json_extract(data, '$.session') = $s
           ORDER BY id DESC LIMIT 1`,
        )
        .get({ s: sessionId });
      if (ev !== null) {
        const e = z.strictObject({ id: z.number().int(), kind: z.string() }).parse(ev);
        context = { label: "event", ref: e.id, text: e.kind };
      }
    }
    return context;
  }

  /**
   * Stores an owner prompt of a TL or EM session with the context it answered, and its
   * `owner_prompt` event (no text), in one immediate transaction. The context is copied now:
   * an open ask to or from the session, else its newest message, else its newest other event.
   * `policy` is called inside the transaction. When capture is off or the retention is 0,
   * only the event is written, with no `prompt_id`.
   */
  recordOwnerPrompt(
    input: {
      readonly uid: string;
      readonly session_id: string;
      readonly role: string;
      readonly project: string;
      readonly card_id: string | null;
      readonly text: string;
    },
    policy: () => OwnerPromptPolicy,
  ): { readonly status: OwnerPromptStatus; readonly prompt_id?: number } {
    return this.#db
      .transaction(() => {
        const status = ownerPromptStatus(policy());
        const fields = {
          session: input.session_id,
          role: input.role,
          project: input.project,
          prompt_length: input.text.length,
          source: "person",
        };
        if (status !== "stored") {
          this.appendEvent("owner_prompt", fields);
          return { status };
        }
        const prompt_id = this.#insertOwnerPrompt(input, []);
        this.appendEvent("owner_prompt", { ...fields, prompt_id });
        return { status, prompt_id };
      })
      .immediate();
  }

  /** Writes the `owner_prompts` row with its context; `extra` are more addresses of the session. */
  #insertOwnerPrompt(
    input: {
      readonly uid: string;
      readonly session_id: string;
      readonly role: string;
      readonly project: string;
      readonly card_id: string | null;
      readonly text: string;
    },
    extra: readonly string[],
  ): number {
    const context = this.#ownerPromptContext(input.session_id, extra);
    const text = cutUtf8(input.text, OWNER_PROMPT_CUT);
    const ctx = cutUtf8(context.text, OWNER_PROMPT_CUT);
    const res = this.#db
      .query(
        `INSERT INTO owner_prompts (uid, at, session_id, role, project, card_id, text,
           truncated, context_kind, context_ref, context_text)
         VALUES ($uid, $at, $session, $role, $project, $card, $text, $truncated,
           $kind, $ref, $ctx)`,
      )
      .run({
        uid: input.uid,
        at: this.#clock.now(),
        session: input.session_id,
        role: input.role,
        project: input.project,
        card: input.card_id,
        text: text.text,
        truncated: text.cut || ctx.cut ? 1 : 0,
        kind: context.label,
        ref: context.ref,
        ctx: ctx.text,
      });
    return Number(res.lastInsertRowid);
  }

  /**
   * Stores an Engineer owner prompt that a worker sent, once per `uid`, with its
   * `session.owner-prompt` event (no text), in one immediate transaction. The first step
   * claims the uid in `ingested_uids`; a uid already there changes nothing and gives
   * `duplicate`. The context is computed from this store's messages for the session id and
   * `eng:<card>`. `policy` is called inside the transaction after the claim: with capture
   * off (`off`) or a retention of 0 (`zero-retention`) the uid is still claimed, the event is
   * written with no `prompt_id`, and no row is stored.
   */
  ingestEngineerPrompt(
    input: {
      readonly uid: string;
      readonly session_id: string;
      readonly project: string;
      readonly card_id: string;
      readonly text: string;
      /** Set by a worker that tells a typed prompt from one devd typed; an old worker leaves it out. */
      readonly source?: "person";
    },
    policy: () => OwnerPromptPolicy,
  ): { readonly status: OwnerPromptStatus | "duplicate" } {
    return this.#db
      .transaction((): { readonly status: OwnerPromptStatus | "duplicate" } => {
        const claim = this.#db
          .query("INSERT INTO ingested_uids (uid, at) VALUES ($uid, $at) ON CONFLICT DO NOTHING")
          .run({ uid: input.uid, at: this.#clock.now() });
        if (claim.changes === 0) return { status: "duplicate" };
        const status = ownerPromptStatus(policy());
        const fields = {
          session: input.session_id,
          role: "engineer",
          project: input.project,
          card: input.card_id,
          prompt_length: input.text.length,
          ...(input.source === undefined ? {} : { source: input.source }),
        };
        if (status !== "stored") {
          this.appendEvent("session.owner-prompt", fields);
          return { status };
        }
        const prompt_id = this.#insertOwnerPrompt({ ...input, role: "engineer" }, [
          `eng:${input.card_id}`,
        ]);
        this.appendEvent("session.owner-prompt", { ...fields, prompt_id });
        return { status };
      })
      .immediate();
  }

  #hasOwnerPrompt(id: number, sessionId: string): boolean {
    return (
      this.#db
        .query("SELECT 1 AS found FROM owner_prompts WHERE id = $id AND session_id = $s")
        .get({ id, s: sessionId }) !== null
    );
  }

  /** The stored owner prompt `id`; null if there is none. */
  getOwnerPrompt(id: number): OwnerPromptRow | null {
    const row = this.#db.query("SELECT * FROM owner_prompts WHERE id = $id").get({ id });
    return row === null ? null : OwnerPromptRow.parse(row);
  }

  /** The stored owner prompts, oldest first. */
  listOwnerPrompts(): OwnerPromptRow[] {
    const rows = this.#db.query("SELECT * FROM owner_prompts ORDER BY id").all();
    return rows.map((r) => OwnerPromptRow.parse(r));
  }

  /** The number of stored owner prompts. */
  countOwnerPrompts(): number {
    const row = this.#db.query("SELECT COUNT(*) AS n FROM owner_prompts").get();
    return z.strictObject({ n: z.number().int() }).parse(row).n;
  }

  /**
   * Deletes owner prompt rows and returns how many. A filter narrows the rows (all given
   * filters must match); no filter deletes every row. Events are not touched.
   */
  purgeOwnerPrompts(filter: { readonly session?: string; readonly before?: number }): number {
    const where: string[] = [];
    const params: Record<string, string | number> = {};
    if (filter.session !== undefined) {
      where.push("session_id = $session");
      params.session = filter.session;
    }
    if (filter.before !== undefined) {
      where.push("at < $before");
      params.before = filter.before;
    }
    const cond = where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`;
    return this.#db.query(`DELETE FROM owner_prompts${cond}`).run(params).changes;
  }

  /** Deletes the owner prompt rows stored before `cutoff` (ms); returns how many. */
  expireOwnerPrompts(cutoff: number): number {
    return this.purgeOwnerPrompts({ before: cutoff });
  }

  /**
   * The daily retention job. Deletes `owner_prompts` rows older than `retentionDays` and
   * `ingested_uids` rows older than 7 days; a row exactly at the limit is kept. Touches no
   * other table. Returns the two counts.
   */
  expireRetention(
    now: number,
    retentionDays: number,
  ): { readonly prompts: number; readonly uids: number } {
    const day = 24 * 60 * 60 * 1000;
    return this.#db
      .transaction(() => ({
        prompts: this.expireOwnerPrompts(now - retentionDays * day),
        uids: this.#db.query("DELETE FROM ingested_uids WHERE at < $cutoff").run({
          cutoff: now - 7 * day,
        }).changes,
      }))
      .immediate();
  }

  /**
   * Deletes the oldest rows of the high-volume event kinds (`PRUNED_EVENT_KINDS`) that are
   * older than `EVENT_RETENTION_MS`, at most `PRUNE_BATCH` rows per call, so a large backlog
   * drains over several passes. Touches no other kind. Returns the number of rows deleted.
   */
  pruneEvents(now: number): number {
    this.#passReads?.clear();
    const marks = PRUNED_EVENT_KINDS.map(() => "?").join(", ");
    return this.#db
      .query(
        `DELETE FROM events WHERE id IN (
           SELECT id FROM events WHERE kind IN (${marks}) AND at < ? ORDER BY id LIMIT ?
         )`,
      )
      .run(...PRUNED_EVENT_KINDS, now - EVENT_RETENTION_MS, PRUNE_BATCH).changes;
  }

  /** The owner prompts of `since` (ms) on, oldest first, for the classifier. */
  ownerPromptsForClassifier(since = 0): OwnerPromptRow[] {
    const rows = this.#db
      .query("SELECT * FROM owner_prompts WHERE at >= $since ORDER BY id")
      .all({ since });
    return rows.map((r) => OwnerPromptRow.parse(r));
  }

  /** Sets (replaces) the hash for `name`, or deletes the row when `sha` is null. */
  setFirstPrompt(name: string, sha: string | null): void {
    if (sha === null) this.#db.query("DELETE FROM first_prompts WHERE name = $name").run({ name });
    else
      this.#db
        .query("INSERT OR REPLACE INTO first_prompts (name, sha) VALUES ($name, $sha)")
        .run({ name, sha });
  }

  /**
   * Deletes the row of `name`, whatever it holds, in one statement; true when it held
   * `sha`. So the first prompt the hook sees clears the hash, and of two calls with the
   * same text only one gets true.
   */
  consumeFirstPrompt(name: string, sha: string): boolean {
    const row = this.#db
      .query("DELETE FROM first_prompts WHERE name = $name RETURNING sha")
      .get({ name });
    return row !== null && z.strictObject({ sha: z.string() }).parse(row).sha === sha;
  }

  /**
   * Sets when a session's turn ended with no waiting hook; null clears it. A change of
   * state logs a `session.idle` or `session.active` event; a repeat logs nothing.
   * Take the write lock before reading; `afterRead` lets tests coordinate a competing writer.
   */
  setIdleSince(sessionId: string, at: number | null, afterRead?: () => void): void {
    this.atomicallyNow(() => {
      const found = this.#db
        .query("SELECT idle_since FROM sessions WHERE session_id = $id")
        .get({ id: sessionId });
      const before = found === null ? null : z.strictObject({ idle_since: epochMs }).parse(found);
      afterRead?.();
      this.#db
        .query("UPDATE sessions SET idle_since = $at WHERE session_id = $id")
        .run({ id: sessionId, at });
      if (before === null) return;
      const was = before.idle_since !== null;
      const now = at !== null;
      if (was === now) return;
      if (!now) {
        this.appendEvent("session.active", { session: sessionId });
        return;
      }
      this.appendEvent("session.idle", {
        session: sessionId,
        reason: this.#idleReason(sessionId),
      });
    });
  }

  /**
   * Why a session goes idle: `gate` or `review` when the newest verify or review call of
   * its card since its last `session.active` event (or its start) is of that kind, else
   * `message`.
   */
  #idleReason(sessionId: string): "message" | "gate" | "review" {
    const session = this.#db
      .query("SELECT card_id, started_at FROM sessions WHERE session_id = $id")
      .get({ id: sessionId });
    const { card_id, started_at } = z
      .strictObject({ card_id: z.string().nullable(), started_at: epochMs })
      .parse(session);
    if (card_id === null) return "message";
    const newest = this.#db
      .query(
        `SELECT kind FROM events
         WHERE kind IN ('verify.attempt', 'review.call')
           AND json_extract(data, '$.card') = $card
           AND id > COALESCE(
             (SELECT MAX(id) FROM events
              WHERE kind = 'session.active' AND json_extract(data, '$.session') = $id), 0)
           AND (at >= $start OR EXISTS (
             SELECT 1 FROM events
             WHERE kind = 'session.active' AND json_extract(data, '$.session') = $id))
         ORDER BY id DESC LIMIT 1`,
      )
      .get({ card: card_id, id: sessionId, start: started_at });
    if (newest === null) return "message";
    const { kind } = z.strictObject({ kind: z.string() }).parse(newest);
    return kind === "verify.attempt" ? "gate" : "review";
  }

  /**
   * Takes a prompt for a session, in one write transaction: refused (false, nothing
   * changed) while `stopping_since` is set; else clears `idle_since` and returns true.
   * `markStopping` takes the same lock, so each prompt and each mark come in one order.
   * `afterRead` is a test seam, called after the read of the mark and before the write.
   */
  acceptPrompt(sessionId: string, afterRead?: () => void): boolean {
    return this.atomicallyNow(() => {
      if (this.#liveSession(sessionId)?.stopping_since != null) return false;
      afterRead?.();
      this.setIdleSince(sessionId, null);
      return true;
    });
  }

  /**
   * Marks a live session as being stopped. In one write transaction it runs `recheck`;
   * when that returns false it sets nothing and returns false. `recheck` reads the
   * conditions of the stop, so no prompt can clear `idle_since` between it and the mark.
   */
  markStopping(sessionId: string, recheck: () => boolean): boolean {
    return this.atomicallyNow(() => {
      const row = this.#liveSession(sessionId);
      if (row === null || row.status === "gone" || row.stopping_since !== null) return false;
      if (!recheck()) return false;
      this.#db
        .query("UPDATE sessions SET stopping_since = $at WHERE session_id = $id")
        .run({ id: sessionId, at: this.#clock.now() });
      return true;
    });
  }

  /** Clears the stopping mark; the session takes prompts again. */
  clearStopping(sessionId: string): void {
    this.#db.query("UPDATE sessions SET stopping_since = NULL WHERE session_id = $id").run({
      id: sessionId,
    });
  }

  /** Sets how many Stop-hook blocks in a row the session has had. */
  setBlocksInRow(sessionId: string, count: number): void {
    this.#db
      .query("UPDATE sessions SET blocks_in_row = $count WHERE session_id = $id")
      .run({ id: sessionId, count });
  }

  /** True when `takeNudge` may take a nudge now: see there for the conditions. */
  #nudgeDue(sessionId: string, addrs: readonly string[], max: number): boolean {
    const row = this.#liveSession(sessionId);
    if (row === null || row.role !== "engineer" || row.nudges_in_attempt >= max) return false;
    const attempt = this.sessionAttempt(sessionId);
    if (this.#outcomes(sessionId).some((e) => e.id > attempt)) return false;
    return this.unansweredAsksFrom(addrs).length === 0 && this.pendingMessages(addrs).length === 0;
  }

  /**
   * Takes one nudge for an Engineer whose card is unfinished. It is due when the current
   * attempt has no `card.done` or `card.blocked` event, none of `addrs` has an unanswered
   * ask or a pending message, and `nudges_in_attempt` is under `max`. Then it raises
   * `nudges_in_attempt` and `blocks_in_row` and clears `idle_since`. The caller reads the
   * state once before the write lock and decides again under it, in one `BEGIN IMMEDIATE`
   * transaction, so a peer connection cannot take a nudge past `max`. `afterRead` is a test
   * seam, called after the first read and before the lock.
   */
  takeNudge(
    sessionId: string,
    addrs: readonly string[],
    max: number,
    afterRead?: () => void,
  ): boolean {
    const first = this.#nudgeDue(sessionId, addrs, max);
    afterRead?.();
    if (!first) return false;
    return this.atomicallyNow(() => {
      if (!this.#nudgeDue(sessionId, addrs, max)) return false;
      this.#db
        .query(
          `UPDATE sessions SET nudges_in_attempt = nudges_in_attempt + 1,
             blocks_in_row = blocks_in_row + 1 WHERE session_id = $id`,
        )
        .run({ id: sessionId });
      this.setIdleSince(sessionId, null);
      return true;
    });
  }

  /** Queues an eligible idle Engineer's nudge and its accounting in one transaction. */
  nudgeIdle(
    sessionId: string,
    addrs: readonly string[],
    max: number,
    text: string,
    idleMs: number,
    afterRead?: () => void,
  ): boolean {
    const due = (): boolean => {
      const row = this.#liveSession(sessionId);
      return (
        row !== null &&
        row.status === "running" &&
        row.role === "engineer" &&
        row.card_id !== null &&
        row.stopping_since === null &&
        row.wait_reason == null &&
        row.idle_since !== null &&
        this.#clock.now() - row.idle_since >= idleMs &&
        this.#nudgeDue(sessionId, addrs, max)
      );
    };
    const first = due();
    afterRead?.();
    if (!first) return false;
    return this.atomicallyNow(() => {
      if (!due()) return false;
      const row = this.#liveSession(sessionId);
      if (row === null || !this.takeNudge(sessionId, addrs, max)) return false;
      const message = this.addDevdMessage({
        kind: "session-nudge",
        type: "message",
        from: "tick",
        to: row.name,
        text,
      });
      this.appendEvent("session.nudged", {
        session: sessionId,
        card: row.card_id,
        count: row.nudges_in_attempt + 1,
        message,
      });
      return true;
    });
  }

  /** Sets a live session's status to running or waiting-in-hook; a session that is not running stays as it is. */
  setSessionLive(sessionId: string, status: "running" | "waiting-in-hook"): void {
    this.#db
      .transaction(() => {
        const row = this.#liveSession(sessionId);
        this.#afterSessionRead?.(sessionId);
        if (row === null || row.state !== "running") return;
        const substate = status === "running" ? "active" : "waiting";
        if (row.substate !== substate)
          this.moveSession(sessionId, row.seq, "running", substate, "status");
        this.#db
          .query(
            `UPDATE sessions SET unreachable_error = NULL, power_state = NULL,
             last_activity_at = NULL, liveness = NULL, unreachable_since = NULL,
             unreachable_from = NULL
           WHERE session_id = $id`,
          )
          .run({ id: sessionId });
      })
      .immediate();
  }

  /**
   * Stores that devd cannot reach a live session. The first call of an episode sets the row to
   * `unreachable`, remembers the state to return to and logs `session.unreachable`; a call
   * during the episode only refreshes the facts. A session that is not running stays as it is.
   * Returns true when the call began an episode.
   */
  markSessionUnreachable(sessionId: string, facts: UnreachableFacts): boolean {
    return this.#db
      .transaction(() => {
        const row = this.#liveSession(sessionId);
        // A reserved remote start has no confirmed handle to probe.
        if (
          row === null ||
          row.state !== "running" ||
          (row.runtime === "remote" && row.handle === "pending")
        )
          return false;
        const now = this.#clock.now();
        const began = row.substate !== "unreachable";
        if (began) this.moveSession(sessionId, row.seq, "running", "unreachable", "unreachable");
        this.#db
          .query(
            `UPDATE sessions SET unreachable_error = $error,
             power_state = COALESCE($power, power_state), last_activity_at = $last,
             liveness = COALESCE($liveness, liveness),
             unreachable_since = COALESCE(unreachable_since, $now),
             unreachable_from = COALESCE(unreachable_from, $from)
           WHERE session_id = $id`,
          )
          .run({
            id: sessionId,
            error: facts.error,
            power: facts.power_state,
            last: facts.last_activity_at,
            liveness: facts.liveness,
            now,
            from: began ? row.status : null,
          });
        if (began) {
          this.appendEvent("session.unreachable", {
            session: sessionId,
            name: row.name,
            card: row.card_id,
            machine: row.machine,
            error: facts.error,
            power_state: facts.power_state,
          });
        }
        return began;
      })
      .immediate();
  }

  /** Returns an unreachable row to the state it had and logs `session.reachable`. */
  markSessionReachable(sessionId: string): boolean {
    return this.#db
      .transaction(() => {
        const row = this.#liveSession(sessionId);
        if (row === null || row.substate !== "unreachable") return false;
        this.moveSession(
          sessionId,
          row.seq,
          "running",
          row.unreachable_from === "waiting-in-hook" ? "waiting" : "active",
          "reachable",
        );
        this.#db
          .query(
            `UPDATE sessions SET unreachable_error = NULL, power_state = NULL,
             last_activity_at = NULL, liveness = NULL, unreachable_since = NULL,
             unreachable_from = NULL
           WHERE session_id = $id`,
          )
          .run({ id: sessionId });
        this.appendEvent("session.reachable", {
          session: sessionId,
          name: row.name,
          card: row.card_id,
          machine: row.machine,
          was_since: row.unreachable_since,
        });
        return true;
      })
      .immediate();
  }

  /** The unreachable rows, oldest first. */
  unreachableSessions(): SessionRow[] {
    return this.listSessions().filter((r) => r.status === "unreachable");
  }

  /** Records that a gone session's usage has been read for the last time. */
  markFinalUsage(sessionId: string): void {
    this.#db
      .query(
        `UPDATE sessions SET final_usage_at = $at
         WHERE session_id = $id AND status = 'gone' AND final_usage_at IS NULL`,
      )
      .run({ id: sessionId, at: this.#clock.now() });
  }

  /**
   * Stores the session's usage, the whole transcript's sum. For an Engineer, the change
   * since the last read is added to its card's token fields, so a card holds each message
   * once however often the transcript is read. Other roles' usage changes no card.
   */
  /** Replaces all of the session's bucket rows with `table`: the last read, not a delta. */
  recordSessionBuckets(sessionId: string, table: SessionBuckets): void {
    const t = SessionBuckets.parse(table);
    this.#db
      .transaction(() => {
        this.#db.query("DELETE FROM session_buckets WHERE session_id = $id").run({ id: sessionId });
        const insert = this.#db.query(
          `INSERT INTO session_buckets (session_id, bucket, turns, input_tokens, cache_read_tokens,
           cache_creation_tokens, output_tokens)
         VALUES ($id, $bucket, $turns, $input_tokens, $cache_read_tokens, $cache_creation_tokens,
           $output_tokens)`,
        );
        for (const bucket of BUCKET_NAMES) insert.run({ id: sessionId, bucket, ...t[bucket] });
      })
      .immediate();
  }

  /** What the previous transcript measures of the session stored; revision 0 when none. */
  transcriptState(sessionId: string): TranscriptState {
    return this.#db.transaction((): TranscriptState => {
      // read-only
      const files = z
        .array(z.strictObject({ path: z.string(), ino: z.number(), offset: z.number().int() }))
        .parse(
          this.#db
            .query("SELECT path, ino, offset FROM transcript_files WHERE session_id = $id")
            .all({ id: sessionId }),
        );
      const entries = this.#db
        .query(
          `SELECT path, named, entry_key, input_tokens, cache_read_tokens, cache_creation_tokens,
             output_tokens, tool_bucket, timed_at, timed_model, timed_version, timed_input_tokens,
             timed_cache_read_tokens, timed_cache_creation_tokens, timed_output_tokens
           FROM transcript_entries WHERE session_id = $id`,
        )
        .all({ id: sessionId })
        .map((r) => entryOfRow(TranscriptEntryRow.parse(r)));
      return { revision: this.#transcriptRevision(sessionId), files, entries };
    })();
  }

  /**
   * Stores one transcript measure in one transaction: the stage's file rows and folded rows,
   * the session's usage and buckets, and the segment messages not yet counted; then adds one
   * to the session's revision. Writes nothing and returns false when the revision is no longer
   * the one the measure read, so of two overlapping measures only one commits.
   */
  commitTranscript(
    sessionId: string,
    stage: TranscriptStage,
    measured: {
      readonly usage: SessionUsage;
      readonly buckets: SessionBuckets;
      readonly messages: readonly SegmentMessage[];
    },
  ): boolean {
    return this.atomicallyNow(() => {
      const rev = this.#db
        .query("SELECT revision FROM transcript_sessions WHERE session_id = $id")
        .get({ id: sessionId });
      const now =
        rev === null ? 0 : z.strictObject({ revision: z.number().int() }).parse(rev).revision;
      if (now !== stage.revision) return false;
      this.#writeTranscriptRows(sessionId, stage);
      this.recordSessionUsage(sessionId, measured.usage);
      this.recordSessionBuckets(sessionId, measured.buckets);
      this.#countNewSegmentMessages(sessionId, measured.messages);
      this.#db
        .query(
          `INSERT INTO transcript_sessions (session_id, revision) VALUES ($id, 1)
           ON CONFLICT (session_id) DO UPDATE SET revision = revision + 1`,
        )
        .run({ id: sessionId });
      return true;
    });
  }

  #transcriptRevision(sessionId: string): number {
    const rev = this.#db
      .query("SELECT revision FROM transcript_sessions WHERE session_id = $id")
      .get({ id: sessionId });
    return rev === null ? 0 : z.strictObject({ revision: z.number().int() }).parse(rev).revision;
  }

  #writeTranscriptRows(sessionId: string, stage: TranscriptStage): void {
    for (const path of stage.cleared) {
      this.#db
        .query("DELETE FROM transcript_entries WHERE session_id = $id AND path = $path")
        .run({ id: sessionId, path });
      this.#db
        .query("DELETE FROM transcript_files WHERE session_id = $id AND path = $path")
        .run({ id: sessionId, path });
    }
    const file = this.#db.query(
      `INSERT OR REPLACE INTO transcript_files (session_id, path, ino, offset)
       VALUES ($id, $path, $ino, $offset)`,
    );
    for (const f of stage.files) file.run({ id: sessionId, ...f });
    const entry = this.#db.query(
      `INSERT OR REPLACE INTO transcript_entries (session_id, path, named, entry_key,
         input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, tool_bucket,
         timed_at, timed_model, timed_version, timed_input_tokens, timed_cache_read_tokens,
         timed_cache_creation_tokens, timed_output_tokens)
       VALUES ($id, $path, $named, $key, $i, $cr, $cc, $o, $bucket, $at, $model, $version, $ti,
         $tcr, $tcc, $to)`,
    );
    for (const e of stage.upserts)
      entry.run({
        id: sessionId,
        path: e.path,
        named: e.named ? 1 : 0,
        key: e.key,
        i: e.usage?.input_tokens ?? null,
        cr: e.usage?.cache_read_tokens ?? null,
        cc: e.usage?.cache_creation_tokens ?? null,
        o: e.usage?.output_tokens ?? null,
        bucket: e.bucket,
        ...timedParams(e.timed),
      });
  }

  /** Counts the measured messages whose id the session's segments do not hold yet. */
  #countNewSegmentMessages(sessionId: string, messages: readonly SegmentMessage[]): void {
    const counted = new Set(
      z
        .array(z.strictObject({ message_id: z.string() }))
        .parse(
          this.#db
            .query("SELECT message_id FROM segment_messages WHERE session_id = $id")
            .all({ id: sessionId }),
        )
        .map((r) => r.message_id),
    );
    this.recordSegmentMessages(
      sessionId,
      messages.filter((m) => !counted.has(m.id)),
    );
  }

  /**
   * The per-bucket sums over every session of the card, whatever its role; null when none of
   * its sessions has bucket rows.
   */
  cardBuckets(cardId: string): SessionBuckets | null {
    const rows = this.#db
      .query<{ bucket: string } & BucketTokens, { card: string }>(
        `SELECT b.bucket AS bucket, SUM(b.turns) AS turns, SUM(b.input_tokens) AS input_tokens,
           SUM(b.cache_read_tokens) AS cache_read_tokens,
           SUM(b.cache_creation_tokens) AS cache_creation_tokens,
           SUM(b.output_tokens) AS output_tokens
         FROM session_buckets b JOIN sessions s ON s.session_id = b.session_id
         WHERE s.card_id = $card GROUP BY b.bucket`,
      )
      .all({ card: cardId });
    if (rows.length === 0) return null;
    const sums = new Map(rows.map((r) => [r.bucket, r]));
    return SessionBuckets.parse(
      Object.fromEntries(
        BUCKET_NAMES.map((name) => {
          const r = sums.get(name);
          return [
            name,
            {
              turns: r?.turns ?? 0,
              input_tokens: r?.input_tokens ?? 0,
              cache_read_tokens: r?.cache_read_tokens ?? 0,
              cache_creation_tokens: r?.cache_creation_tokens ?? 0,
              output_tokens: r?.output_tokens ?? 0,
            },
          ];
        }),
      ),
    );
  }

  /**
   * The read and the writes run in one `BEGIN IMMEDIATE` transaction. A deferred one reads
   * first, and its later write fails at once with SQLITE_BUSY when a peer committed in
   * between, because the busy timeout cannot help a read snapshot that is out of date.
   */
  recordSessionUsage(sessionId: string, usage: SessionUsage): void {
    const u = SessionUsage.parse(usage);
    this.#db
      .transaction(() => {
        const row = this.#liveSession(sessionId);
        if (row === null) return;
        this.#db
          .query(
            `UPDATE sessions SET input_tokens = $input_tokens, cache_read_tokens = $cache_read_tokens,
             cache_creation_tokens = $cache_creation_tokens, output_tokens = $output_tokens
           WHERE session_id = $id`,
          )
          .run({ id: sessionId, ...u });
        if (row.role !== "engineer" || row.card_id === null) return;
        this.#db
          .query(
            `UPDATE cards SET
             input_tokens = COALESCE(input_tokens, 0) + $input,
             cache_read_tokens = COALESCE(cache_read_tokens, 0) + $cache_read,
             cache_creation_tokens = COALESCE(cache_creation_tokens, 0) + $cache_creation,
             output_tokens = COALESCE(output_tokens, 0) + $output
           WHERE card_id = $card`,
          )
          .run({
            card: row.card_id,
            input: u.input_tokens - (row.input_tokens ?? 0),
            cache_read: u.cache_read_tokens - (row.cache_read_tokens ?? 0),
            cache_creation: u.cache_creation_tokens - (row.cache_creation_tokens ?? 0),
            output: u.output_tokens - (row.output_tokens ?? 0),
          });
      })
      .immediate();
  }

  /** Inserts a card row unless the card has one; an existing row is left as it is. */
  insertCardIfMissing(row: CardRow): boolean {
    const r = CardRow.parse(row);
    const res = this.#db
      .query(
        `INSERT OR IGNORE INTO cards (card_id, repo, card_class, spawn_time, merge_time, wall_time_ms,
          input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens)
         VALUES ($card_id, $repo, $card_class, $spawn_time, $merge_time, $wall_time_ms,
          $input_tokens, $cache_read_tokens, $cache_creation_tokens, $output_tokens)`,
      )
      .run(r);
    return res.changes === 1;
  }

  /** Gives a card that has no class this one. A class that is already stored is kept. */
  setCardClassIfNull(cardId: CardId, cardClass: CardClass): boolean {
    const res = this.#db
      .query("UPDATE cards SET card_class = $cls WHERE card_id = $card AND card_class IS NULL")
      .run({ card: cardId, cls: CardClass.parse(cardClass) });
    return res.changes === 1;
  }

  /** Sets the spawn time of a card row that has none and has not landed. */
  setSpawnTimeIfNull(cardId: CardId, spawnTime: number): boolean {
    const res = this.#db
      .query(
        "UPDATE cards SET spawn_time = $t WHERE card_id = $card AND spawn_time IS NULL AND merge_time IS NULL",
      )
      .run({ card: cardId, t: spawnTime });
    return res.changes === 1;
  }

  /** Deletes a card row that has neither a spawn time nor a landing. */
  deleteUnspawnedCard(cardId: CardId): boolean {
    const res = this.#db
      .query(
        "DELETE FROM cards WHERE card_id = $card AND spawn_time IS NULL AND merge_time IS NULL",
      )
      .run({ card: cardId });
    return res.changes === 1;
  }

  getCard(cardId: CardId): CardRow | null {
    const row = this.#db.query("SELECT * FROM cards WHERE card_id = $card").get({ card: cardId });
    return row === null ? null : CardRow.parse(row);
  }

  /**
   * Writes the landing of a card once: merge time, wall time (merge time minus spawn
   * time, or null without a spawn time or when the merge is before the spawn) and class. A card without a row gets one. A
   * card that already has a merge time is left as it is, and so are its token totals.
   * Returns true when this call wrote the landing.
   */
  recordMerge(landing: {
    readonly card_id: CardId;
    readonly repo: string;
    readonly merge_time: number;
    readonly card_class: CardClass;
  }): boolean {
    const l = z
      .strictObject({
        card_id: CardId,
        repo: z.string().min(1),
        merge_time: z.number().int().nonnegative(),
        card_class: CardClass,
      })
      .parse(landing);
    this.insertCardIfMissing({
      card_id: l.card_id,
      repo: l.repo,
      card_class: null,
      spawn_time: null,
      merge_time: null,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    const res = this.#db
      .query(
        `UPDATE cards SET merge_time = $merge_time, card_class = $card_class,
           wall_time_ms = CASE WHEN spawn_time IS NULL OR $merge_time < spawn_time THEN NULL
                              ELSE $merge_time - spawn_time END
         WHERE card_id = $card_id AND merge_time IS NULL`,
      )
      .run({ card_id: l.card_id, merge_time: l.merge_time, card_class: l.card_class });
    return res.changes === 1;
  }

  /**
   * Records the commit a direct ship is about to push for the card, replacing any earlier one.
   * The time stays when the stored commit is the same.
   */
  recordLanding(cardId: CardId, commit: string): void {
    this.#db
      .query(
        `INSERT INTO ship_landings (card_id, commit_sha, at) VALUES ($card, $commit, $at)
         ON CONFLICT (card_id) DO UPDATE SET
           at = CASE WHEN commit_sha = excluded.commit_sha THEN at ELSE excluded.at END,
           commit_sha = excluded.commit_sha`,
      )
      .run({ card: cardId, commit: GitObjectId.parse(commit), at: this.#clock.now() });
  }

  /** Writes the landing of one repo of the card, replacing the earlier one of that repo. */
  recordRepoLanding(landing: RepoLandingInput): void {
    const l = RepoLandingInput.parse(landing);
    this.#db
      .query(
        `INSERT OR REPLACE INTO repo_landings (card_id, repo_key, repo, commit_sha, base_commit,
           head_tree, changed_files, at, merged_at)
         VALUES ($card_id, $repo_key, $repo, $commit_sha, $base_commit, $head_tree,
           $changed_files, $at, $merged_at)`,
      )
      .run({ ...l, at: this.#clock.now() });
  }

  /** The repo landings of the card, in the order of its repos. Empty for a card of one repo. */
  repoLandings(card: string): RepoLandingRow[] {
    const rows = this.#db
      .query(
        `SELECT l.* FROM repo_landings l
         LEFT JOIN card_repos r ON r.card_id = l.card_id AND r.repo_key = l.repo_key
         WHERE l.card_id = $card ORDER BY r.position, l.repo_key`,
      )
      .all({ card });
    return z.array(RepoLandingRow).parse(rows);
  }

  /**
   * The newest `card.landed` event of the card: its id, `seq`, time, landing commit and repo
   * commits, or null when it has none. `commit` and `repos` are null on a legacy event.
   */
  newestLanding(card: string): NewestLanding | null {
    const e = this.eventWhere("card.landed", { card }, "newest");
    if (e === null) return null;
    return { id: e.id, at: e.at, ...LandedIdentity.parse(e.data) };
  }

  /**
   * `newestLanding` for a reader that must not fail on an event of the legacy shape: one with no
   * `seq` or no commit still answers, with null for what it lacks.
   */
  newestLandingLenient(card: string): Omit<NewestLanding, "seq"> | null {
    const e = this.eventWhere("card.landed", { card }, "newest");
    if (e === null) return null;
    const parsed = LandedIdentity.partial({ seq: true }).safeParse(e.data);
    return {
      id: e.id,
      at: e.at,
      commit: null,
      repos: null,
      ...(parsed.success ? parsed.data : {}),
    };
  }

  /** The `card.landed` of `card` with this `seq`, or null when the card has none. */
  landingBySeq(card: string, seq: number): NewestLanding | null {
    const e = this.eventWhere("card.landed", { card, seq }, "newest");
    return e === null ? null : { id: e.id, at: e.at, ...LandedIdentity.parse(e.data) };
  }

  /**
   * Writes the landing commit of the card and, when it is a new landing, one `card.landed`
   * with the next `seq`, the source, and the commits. A changed repository, project, or
   * commit starts a new landing. Missing source fields on a legacy retry keep its identity.
   * It takes the write lock first, or joins the one that its caller holds.
   */
  recordLandingEvent(
    card: CardId,
    connection: string,
    commit: string,
    source: LandingSource | null,
  ): boolean {
    return this.atomicallyNow(() => {
      const sha = GitObjectId.parse(commit);
      const repos = this.repoLandings(card).map((r) => ({
        repo_key: r.repo_key,
        commit_sha: r.commit_sha,
      }));
      const newest = this.newestLanding(card);
      const isNew =
        newest === null ||
        newest.commit !== sha ||
        JSON.stringify(newest.repos) !== JSON.stringify(repos) ||
        changedLandingSource(newest, source);
      this.recordLanding(card, sha);
      if (isNew) {
        // A later landing starts with no state of the earlier one.
        if (newest !== null) this.#resetForLanding(card);
        this.appendEvent("card.landed", {
          card,
          connection,
          seq: (newest?.seq ?? 0) + 1,
          commit: sha,
          ...(source === null ? {} : { repo: source.repo }),
          ...(source?.project === undefined ? {} : { project: source.project }),
          repos,
        });
        this.openLandedCard(card, sha);
      }
      return isNew;
    });
  }

  /** The landed state of the card, or null when it has none. */
  cardLandingState(card: string): LandingStateRow | null {
    const row = this.#db.query("SELECT * FROM landing_state WHERE card_id = $card").get({ card });
    return row === null ? null : LandingStateRow.parse(row);
  }

  /** The post-merge tasks of the card, oldest first. */
  cardTasks(card: string): TaskRow[] {
    return z
      .array(TaskRow)
      .parse(
        this.#db
          .query("SELECT * FROM task WHERE card_id = $card ORDER BY created_at, task_id")
          .all({ card }),
      );
  }

  /** The newest task of a card, by landing `seq`. */
  #newestTask(card: string, seq: number): TaskRow | null {
    const row = this.#db
      .query("SELECT * FROM task WHERE task_id = $id")
      .get({ id: `${card}:${seq}:post-merge-verify` });
    return row === null ? null : TaskRow.parse(row);
  }

  /**
   * The one writer of `landing_state` and `task`. `expectedSeq` is the `seq` of the card's row, 0
   * for a card with none: with another `seq` nothing is written and the current row is returned.
   * The step is one of: the landing (`verifying/landed`: opens the task, voiding a live one of an
   * earlier landing, at `seq + 1`), the claim (`verifying/post-merge-verify` with no outcome: the
   * open task runs), or the verdict (an `outcome`: `PASS` gives `done/verified`, any other
   * leaves `verifying/post-merge-verify`; the task closes). A step that is already applied, or
   * that names a commit other than the task's, writes nothing. All in one transaction.
   */
  advanceCardState(
    card: string,
    expectedSeq: number,
    state: LandingStateRow["state"],
    substate: LandingStateRow["substate"],
    step: CardStateStep,
  ): CardStateAdvance {
    return this.atomicallyNow((): CardStateAdvance => {
      const cur = this.cardLandingState(card);
      if ((cur?.seq ?? 0) !== expectedSeq) return { applied: false, row: cur };
      const at = this.#clock.now();
      const task = cur === null ? null : this.#newestTask(card, cur.seq);
      const done = this.#applyStep(card, cur, task, { state, substate }, step, at);
      return { applied: done, row: this.cardLandingState(card) };
    });
  }

  #applyStep(
    card: string,
    cur: LandingStateRow | null,
    task: TaskRow | null,
    to: { state: LandingStateRow["state"]; substate: LandingStateRow["substate"] },
    step: CardStateStep,
    at: number,
  ): boolean {
    if (to.state === "verifying" && to.substate === "landed")
      return this.#openTask(card, cur, task, step, at);
    if (cur === null || task === null || task.commit_sha !== step.commit) return false;
    if (step.outcome === undefined) return this.#claimTask(card, cur, task, to, step, at);
    return this.#closeTask(card, cur, task, to, step.outcome, at);
  }

  #moveCard(
    card: string,
    seq: number,
    to: { state: LandingStateRow["state"]; substate: LandingStateRow["substate"] },
    at: number,
  ): void {
    this.#db
      .query(
        `INSERT INTO landing_state (card_id, state, substate, seq, updated_at)
         VALUES ($card, $state, $substate, $seq, $at)
         ON CONFLICT (card_id) DO UPDATE SET state = excluded.state,
           substate = excluded.substate, seq = excluded.seq, updated_at = excluded.updated_at`,
      )
      .run({ card, state: to.state, substate: to.substate, seq, at });
  }

  /** The landing step: voids a live task of an earlier landing and opens the next one. */
  #openTask(
    card: string,
    cur: LandingStateRow | null,
    task: TaskRow | null,
    step: CardStateStep,
    at: number,
  ): boolean {
    if (cur?.substate === "landed" && task?.state === "open" && task.commit_sha === step.commit)
      return false;
    const seq = (cur?.seq ?? 0) + 1;
    this.#db
      .query(
        "UPDATE task SET state = 'void', closed_at = $at WHERE card_id = $card AND state IN ('open', 'running')",
      )
      .run({ card, at });
    this.#db
      .query(
        `INSERT INTO task (task_id, card_id, kind, state, commit_sha, created_at)
         VALUES ($id, $card, 'post-merge-verify', 'open', $commit, $at)`,
      )
      .run({ id: `${card}:${seq}:post-merge-verify`, card, commit: step.commit, at });
    this.#moveCard(card, seq, { state: "verifying", substate: "landed" }, at);
    return true;
  }

  /** The claim step: the open task runs. */
  #claimTask(
    card: string,
    cur: LandingStateRow,
    task: TaskRow,
    to: { state: LandingStateRow["state"]; substate: LandingStateRow["substate"] },
    step: CardStateStep,
    at: number,
  ): boolean {
    if (to.state !== "verifying" || to.substate !== "post-merge-verify") return false;
    if (task.state !== "open") return false;
    this.#db
      .query(
        `UPDATE task SET state = 'running', claimer = $claimer, session_id = $session, started_at = $at
         WHERE task_id = $id`,
      )
      .run({
        id: task.task_id,
        claimer: step.claimer ?? null,
        session: step.session ?? null,
        at,
      });
    this.#moveCard(card, cur.seq, to, at);
    return true;
  }

  /** The verdict step: the task closes with its outcome; a PASS finishes the card. */
  #closeTask(
    card: string,
    cur: LandingStateRow,
    task: TaskRow,
    to: { state: LandingStateRow["state"]; substate: LandingStateRow["substate"] },
    outcome: "PASS" | "FAIL" | "CANNOT_JUDGE",
    at: number,
  ): boolean {
    const wanted = outcomeState(outcome);
    if (to.state !== wanted.state || to.substate !== wanted.substate) return false;
    if (cur.state === "done" || task.state === "void") return false;
    if (task.state === "closed" && task.outcome === outcome && cur.substate === wanted.substate)
      return false;
    this.#db
      .query(
        `UPDATE task SET state = 'closed', closed_at = COALESCE(closed_at, $at), finished_at = $at,
           outcome = $outcome WHERE task_id = $id`,
      )
      .run({ id: task.task_id, outcome, at });
    this.#moveCard(card, cur.seq, wanted, at);
    return true;
  }

  /** The landing of `commit`: opens the card at `verifying/landed` with its open task. */
  openLandedCard(card: string, commit: string): CardStateAdvance {
    return this.advanceCardState(
      card,
      this.cardLandingState(card)?.seq ?? 0,
      "verifying",
      "landed",
      { commit },
    );
  }

  /** The verifier claims the open task of the card's landing. */
  claimLandedCard(
    card: string,
    commit: string,
    session: string,
    claimer = "verifier",
  ): CardStateAdvance {
    const cur = this.cardLandingState(card);
    if (cur === null) return { applied: false, row: null };
    return this.advanceCardState(card, cur.seq, "verifying", "post-merge-verify", {
      commit,
      session,
      claimer,
    });
  }

  /** The verdict of the verifier closes the task: a PASS finishes the card, any other leaves it verifying. */
  closeLandedCard(
    card: string,
    commit: string,
    outcome: "PASS" | "FAIL" | "CANNOT_JUDGE",
  ): CardStateAdvance {
    const cur = this.cardLandingState(card);
    if (cur === null) return { applied: false, row: null };
    const to = outcomeState(outcome);
    return this.advanceCardState(card, cur.seq, to.state, to.substate, { commit, outcome });
  }

  /**
   * Each card whose newest `card.landed` has a commit, no `card.done` after it and no
   * `landing_state` row, with its verdict for that commit: the cards the tick adopts.
   */
  landedCardsToAdopt(): {
    card: string;
    commit: string;
    verdict: PmvVerdictRow["verdict"] | null;
  }[] {
    const rows = z.array(z.object({ card: z.string(), commit: z.string().nullable() })).parse(
      this.#db
        .query(
          `SELECT json_extract(data, '$.card') AS card, json_extract(data, '$.commit') AS "commit"
             FROM events WHERE kind = 'card.landed' AND json_valid(data)
               AND json_extract(data, '$.card') IS NOT NULL
             GROUP BY card HAVING MAX(id) AND card NOT IN (SELECT card_id FROM landing_state)
             ORDER BY card`,
        )
        .all(),
    );
    return rows.flatMap((r) =>
      r.commit === null || this.hasCardDone(r.card)
        ? []
        : [
            {
              card: r.card,
              commit: r.commit,
              verdict: this.getPmvVerdict(r.card, r.commit)?.verdict ?? null,
            },
          ],
    );
  }

  /**
   * Drops the post-merge verdicts, waits and holds of the card, and the review state of its
   * earlier landing: the review rows before now stop counting. `cap_extra` stays.
   */
  #resetForLanding(card: string): void {
    this.#db.query("DELETE FROM pmv_verdicts WHERE card_id = $card").run({ card });
    this.#db.query("DELETE FROM pmv_waits WHERE card_id = $card").run({ card });
    this.#db
      .query(
        `INSERT INTO review_budgets (card_id, review_from)
         VALUES ($card, COALESCE((SELECT MAX(id) FROM review_verdicts WHERE card_id = $card), 0))
         ON CONFLICT (card_id) DO UPDATE SET
           rebased_at = NULL, no_verdict_attempts = 0, review_from = excluded.review_from`,
      )
      .run({ card });
  }

  /**
   * The id of the card's newest `card.landed`, or 0 when it has none. An event with an id at
   * or below it belongs to an earlier landing.
   */
  landingFloor(card: string): number {
    return this.eventWhere("card.landed", { card }, "newest")?.id ?? 0;
  }

  /**
   * Each card that devd's own state shows as ended, with the time (ms) of the event that ended it:
   * its newest `card.done` or `card.moved` event is a `card.done` or a move to done or canceled.
   * A later move to another state reopens it. The tracker's stage is not read, so a manual move
   * there changes nothing.
   */
  endedCards(): { card: string; at: number }[] {
    return this.#wholeRead(
      "endedCards",
      ENDED_CARDS,
      () =>
        [...this.fold(endedCardsFold)]
          .filter(([, v]) => v.ended)
          .map(([card, v]) => ({ card, at: v.at }))
          .sort((a, b) => (a.card < b.card ? -1 : 1)),
      // The fold applies only added events, so the newest id shows a change.
      () =>
        String(
          z
            .object({ m: z.number().nullable() })
            .parse(
              this.#db
                .query("SELECT max(id) AS m FROM events WHERE kind IN ('card.done', 'card.moved')")
                .get(),
            ).m ?? 0,
        ),
    ).map((r) => ({ ...r }));
  }

  /**
   * Each card with a `card.landed` event and no live session whose landing is settled or
   * expired, with the time (ms) of its newest `card.landed`. A landing is settled when a
   * stored PASS holds for its commit, or a `card.done` is newer than it. An unsettled one
   * expires `LANDING_EXPIRES_MS` after the later of the landing and the card's newest
   * verdict. Any other landed card is absent: its worktree is kept. A `ship_landings` row
   * alone never lists a card: it is written before the push.
   */
  landedCardsWithoutSession(): { card: string; at: number }[] {
    const live = new Set(this.liveSessions().map((s) => s.card_id));
    const landings = z
      .array(
        z.object({
          card: z.string(),
          id: z.number(),
          at: z.number(),
          commit: z.string().nullable(),
        }),
      )
      .parse(
        this.#db
          .query(
            `SELECT json_extract(data, '$.card') AS card, MAX(id) AS id, at,
               json_extract(data, '$.commit') AS "commit"
             FROM events WHERE kind = 'card.landed' AND json_valid(data)
               AND json_extract(data, '$.card') IS NOT NULL
             GROUP BY card ORDER BY card`,
          )
          .all(),
      );
    const done = new Map<string, number>();
    const doneRows = z.array(z.object({ card: z.string(), id: z.number() })).parse(
      this.#db
        .query(
          `SELECT json_extract(data, '$.card') AS card, MAX(id) AS id
           FROM events WHERE kind = 'card.done' AND json_valid(data)
             AND json_extract(data, '$.card') IS NOT NULL GROUP BY card`,
        )
        .all(),
    );
    for (const r of doneRows) done.set(r.card, r.id);
    const verdicts = new Map<string, { passed: Set<string>; newest: number }>();
    for (const v of this.allPmvVerdicts()) {
      const held = verdicts.get(v.card_id) ?? { passed: new Set<string>(), newest: 0 };
      if (v.verdict === "PASS") held.passed.add(v.commit_sha);
      held.newest = Math.max(held.newest, v.at);
      verdicts.set(v.card_id, held);
    }
    const now = this.#clock.now();
    return landings
      .filter((l) => !live.has(l.card))
      .filter((l) => {
        const seen = verdicts.get(l.card);
        const settled =
          (done.get(l.card) ?? 0) > l.id || (l.commit !== null && seen?.passed.has(l.commit));
        return settled || now - Math.max(l.at, seen?.newest ?? 0) > LANDING_EXPIRES_MS;
      })
      .map((l) => ({ card: l.card, at: l.at }));
  }

  /** True when the card has landed and its newest landing is not settled (see `landedCardsWithoutSession`). */
  hasUnsettledLanding(card: string): boolean {
    const landing = this.newestLandingLenient(card);
    if (landing === null) return false;
    if (this.hasCardDone(card)) {
      // A FAIL verdict for the newest landing reopens it, also after `devd done`.
      return (
        landing.commit !== null && this.getPmvVerdict(card, landing.commit)?.verdict === "FAIL"
      );
    }
    return landing.commit === null || this.getPmvVerdict(card, landing.commit)?.verdict !== "PASS";
  }

  /** When the card's newest `card.landed` was written (ms), or null when it has none. */
  newestLandingAt(card: string): number | null {
    return this.eventWhere("card.landed", { card }, "newest")?.at ?? null;
  }

  /** `cardEventsOfKind`, without the events of an earlier landing. */
  landedEventsOfKind(card: string, ...kinds: string[]): EventRow[] {
    const floor = this.landingFloor(card);
    return this.cardEventsOfKind(card, ...kinds).filter((e) => e.id > floor);
  }

  /**
   * The events of `kinds` since each card's newest landing, for every card, in one read. Its
   * `landedEventsOfKind` answers like `Store.landedEventsOfKind` for those kinds, at the time
   * of this read. A rule that checks many cards reads it once before its loop.
   */
  landedEventsSnapshot(...kinds: string[]): LandedEvents {
    const rows = this.#db
      .query(
        `SELECT r.id, r.at, r.kind, r.data FROM events r
         WHERE r.kind IN (SELECT value FROM json_each($kinds)) AND json_valid(r.data)
         AND r.id > COALESCE((SELECT MAX(l.id) FROM events l
           WHERE l.kind = 'card.landed' AND json_valid(l.data)
           AND json_extract(l.data, '$.card') = json_extract(r.data, '$.card')), 0)
         ORDER BY r.id`,
      )
      .all({ $kinds: JSON.stringify(kinds.map((k) => EventKind.parse(k))) });
    const byCard = new Map<string, EventRow[]>();
    for (const e of this.#eventRows("landedEventsSnapshot", rows)) {
      const card = String(e.data.card);
      byCard.set(card, [...(byCard.get(card) ?? []), e]);
    }
    return {
      landedEventsOfKind: (card, ...wanted) =>
        (byCard.get(card) ?? []).filter((e) => wanted.includes(e.kind)),
    };
  }

  /**
   * The commits that have a `card.handoff` since the card's newest landing, for every card, in
   * one read. Each entry is `handoffKey(card, commit)`.
   */
  landedHandoffs(): Set<string> {
    const rows = this.#db
      .query(
        `SELECT r.id, r.at, r.kind, r.data FROM events r WHERE r.kind = 'card.handoff'
         AND json_valid(r.data) AND r.id > COALESCE((SELECT MAX(l.id) FROM events l
           WHERE l.kind = 'card.landed' AND json_valid(l.data)
           AND json_extract(l.data, '$.card') = json_extract(r.data, '$.card')), 0)`,
      )
      .all();
    return new Set(
      this.#eventRows("landedHandoffs", rows).map((e) =>
        handoffKey(String(e.data.card), String(e.data.commit)),
      ),
    );
  }

  /**
   * Finishes the landing of a card in one step: the card's landing commit, the merge, and the
   * `card.landed` of a new landing. A repeat writes only what is missing. Returns whether the
   * landing is new.
   */
  finishLanding(
    landing: {
      readonly card_id: CardId;
      readonly commit: string;
      readonly repo: string;
      readonly merge_time: number;
      readonly card_class: CardClass;
      readonly connection: string;
    },
    source: LandingSource | null = { repo: landing.repo },
  ): boolean {
    const { card_id: card, connection } = landing;
    return this.#db
      .transaction((): boolean => {
        const isNew = this.recordLandingEvent(card, connection, landing.commit, source);
        this.recordMerge({
          card_id: card,
          repo: landing.repo,
          merge_time: landing.merge_time,
          card_class: landing.card_class,
        });
        return isNew;
      })
      .immediate();
  }

  /**
   * Records a landing that `devd ship` did not make, in one step, and returns the card's
   * landing commit and the `seq` of its newest landing. A landing of another commit is kept:
   * nothing is written. A repeat with the
   * same commit writes only the parts that are missing, so a half-written landing is finished.
   */
  adoptLanding(
    landing: {
      readonly card_id: CardId;
      readonly commit: string;
      readonly repo: string;
      readonly merge_time: number;
      readonly card_class: CardClass;
      readonly connection: string;
      readonly project: string;
    },
    source: LandingSource | null = { repo: landing.repo, project: landing.project },
  ): AdoptedLanding {
    const { card_id: card, connection, project, repo } = landing;
    const commit = GitObjectId.parse(landing.commit);
    return this.#db
      .transaction((): AdoptedLanding => {
        const existing = this.landingCommit(card);
        if (existing !== null && existing !== commit)
          return { commit: existing, seq: this.newestLanding(card)?.seq ?? 0 };
        if (existing === null)
          this.#db
            .query(
              "INSERT INTO ship_landings (card_id, commit_sha, at) VALUES ($card, $commit, $at)",
            )
            .run({ card, commit, at: this.#clock.now() });
        const merged = this.recordMerge({
          card_id: card,
          repo,
          merge_time: landing.merge_time,
          card_class: landing.card_class,
        });
        const landed = this.recordLandingEvent(card, connection, commit, source);
        if (existing === null || merged || landed)
          this.appendEvent("card.landing-adopted", { card, commit, repo, project });
        return { commit, seq: this.newestLanding(card)?.seq ?? 0 };
      })
      .immediate();
  }

  /** When the card's landing was recorded (ms), or null when it has none. */
  landingTime(cardId: CardId | string): number | null {
    const row = this.#db
      .query("SELECT at FROM ship_landings WHERE card_id = $card")
      .get({ card: cardId });
    return row === null ? null : z.strictObject({ at: z.number() }).parse(row).at;
  }

  landingCommit(cardId: CardId): string | null {
    const row = this.#db
      .query("SELECT commit_sha FROM ship_landings WHERE card_id = $card")
      .get({ card: cardId });
    return row === null ? null : z.strictObject({ commit_sha: GitObjectId }).parse(row).commit_sha;
  }

  /**
   * Stores a `devd pmv` verdict, replacing the row of the same card and commit, appends a
   * `pmv.verdict` event so the replaced verdict stays in the log, and adds the call's usage to the card's token fields (a null field counts as 0), in one step.
   * A `landing` that is not the `seq` of the card's newest landing writes nothing, usage
   * included: the run began before a later landing.
   * With `verifier`, the id of the reporting session, it throws unless that session is the
   * running verifier started for this card's newest landing and this commit.
   */
  recordPmvVerdict(
    row: PmvVerdictInput,
    usage: SessionUsage,
    landing?: number,
    verifier?: string,
  ): { stored: true } | Superseded {
    const { waits = [], facts, repair, open, call, ...r } = PmvVerdictInput.parse(row);
    const u = SessionUsage.parse(usage);
    return this.#db
      .transaction((): { stored: true } | Superseded => {
        if (this.landingSuperseded(r.card_id, landing)) return { superseded: true };
        this.#requireVerifier(verifier, r.card_id, r.commit_sha);
        this.#requireNoAcceptedCannotJudge(verifier, r.card_id, r.commit_sha);
        const rowid = this.#claimId("pmv_verdicts");
        this.#db
          .query(
            `INSERT OR REPLACE INTO pmv_verdicts (rowid, card_id, commit_sha, verdict, criteria, at,
             review_tool, review_model, review_model_version, review_input_tokens,
             review_output_tokens, design_sha256, design_updated_at)
           VALUES ($rowid, $card_id, $commit_sha, $verdict, $criteria, $at, $review_tool,
             $review_model, $review_model_version, $review_input_tokens, $review_output_tokens,
             $design_sha256, $design_updated_at)`,
          )
          .run({
            rowid,
            ...r,
            at: this.#clock.now(),
            ...callValues(call),
            ...this.#startDesign(verifier),
          });
        this.appendEvent("pmv.verdict", {
          card: r.card_id,
          commit: r.commit_sha,
          verdict: r.verdict,
          writer: OUTCOME_WRITER,
          ...definedOnly({ repair, open, seq: landing, session: verifier }),
          ...(facts === undefined
            ? {}
            : {
                facts: {
                  environment: facts.environment,
                  ...(facts.holds === undefined ? {} : { holds: facts.holds }),
                  command_failure: facts.command_failure,
                  open_deployed_criteria: facts.open_deployed_criteria,
                },
              }),
        });
        const key = { card: r.card_id, commit: r.commit_sha };
        this.#db
          .query(
            "DELETE FROM pmv_waits WHERE card_id = $card AND commit_sha = $commit AND kind != 'dependency'",
          )
          .run(key);
        if (r.verdict === "FAIL") {
          for (const wait of waits) {
            this.#db
              .query(
                `INSERT INTO pmv_waits (card_id, commit_sha, criterion, kind, version, at)
             VALUES ($card, $commit, $criterion, $kind, $version, $at)`,
              )
              .run({ ...key, ...wait, at: this.#clock.now() });
            this.appendEvent("pmv.wait", { ...key, ...wait });
          }
        }
        this.closeLandedCard(r.card_id, r.commit_sha, r.verdict);
        // A passing check ends the told failure of this commit, so a later failure is told again.
        if (r.verdict === "PASS" && this.pmvFailTold(r.card_id, r.commit_sha))
          this.appendEvent("pmv.fail-cleared", { card: r.card_id, commit: r.commit_sha });
        this.#db
          .query(
            `UPDATE cards SET
             input_tokens = COALESCE(input_tokens, 0) + $input_tokens,
             cache_read_tokens = COALESCE(cache_read_tokens, 0) + $cache_read_tokens,
             cache_creation_tokens = COALESCE(cache_creation_tokens, 0) + $cache_creation_tokens,
             output_tokens = COALESCE(output_tokens, 0) + $output_tokens
           WHERE card_id = $card`,
          )
          .run({ card: r.card_id, ...u });
        return { stored: true };
      })
      .immediate();
  }

  /** True when `landing` is given and is not the `seq` of the card's newest landing. */
  /** Throws a RangeError when `session` is given and may not report the verdict. */
  #requireVerifier(session: string | undefined, card: string, commit: string): void {
    const refused = session === undefined ? null : this.verifierRefusal(session, card, commit);
    if (refused !== null) throw new RangeError(refused);
  }

  /**
   * Throws a RangeError when `session` already has an accepted CANNOT_JUDGE report for this
   * commit that no reopen followed: a second report would replace the row before the team lead
   * is told of the first. A reopen starts a new verifier, whose report is a new start.
   */
  #requireNoAcceptedCannotJudge(session: string | undefined, card: string, commit: string): void {
    if (session === undefined) return;
    const stored = this.getPmvVerdict(card, commit);
    if (stored === null || stored.verdict !== "CANNOT_JUDGE") return;
    const last = this.cardEventsOfKind(card, "pmv.verdict")
      .filter((e) => e.data.commit === commit)
      .at(-1);
    const reopened = this.cardEventsOfKind(card, "verify.reopened").at(-1)?.id ?? 0;
    if (last?.data.session === session && last.id > reopened)
      throw new RangeError(
        `the verifier ${session} already reported CANNOT_JUDGE for ${card}; nothing was replaced`,
      );
  }

  /**
   * Why `session` may not report the verdict of `card` at `commit`, or null when it may: it
   * must be a live verifier of the card, or the release session that started for it, started
   * for the card's newest landing and this commit.
   */
  verifierRefusal(session: string, card: string, commit: string): string | null {
    const row = this.#liveSession(session);
    // The start of this very session: a later verifier of the card does not vouch for it.
    const started = this.eventWhere("verify.started", { card, session }, "newest");
    // A release session reports for each card it was started for, whatever card its row names.
    const ofRelease = typeof started?.data.release === "string";
    if (row === null || row.verifier !== true || (row.card_id !== card && !ofRelease))
      return `session ${session} is not the verifier of ${card}`;
    if (row.status === "gone" || row.status === "unreachable")
      return `the verifier session ${session} has ended`;
    const newest = this.newestLanding(card);
    if (
      newest === null ||
      started === null ||
      started.data.commit !== commit ||
      started.data.seq !== newest.seq
    )
      return `the verifier of ${card} was not started for its newest landing`;
    // A reopen orders a new verifier: a run that began before it may not report.
    const reopened = this.cardEventsOfKind(card, "verify.reopened").at(-1)?.id ?? 0;
    if (started.id < reopened)
      return `the verifier session ${session} started before the card was reopened; a new verifier must report`;
    return null;
  }

  landingSuperseded(card: string, landing: number | undefined): boolean {
    if (landing === undefined) return false;
    const seq = this.eventWhere("card.landed", { card }, "newest")?.data.seq;
    return seq !== landing;
  }

  /** Every wait row of every kind: the card and the time, for `devd metrics stuck`. */
  pmvWaitMarks(): { card_id: string; at: number }[] {
    return this.#db
      .query<{ card_id: string; at: number }, []>("SELECT card_id, at FROM pmv_waits")
      .all();
  }

  /** Every ask to the owner, open or closed, oldest first. */
  ownerAsks(): MessageRow[] {
    const rows = this.#db
      .query("SELECT * FROM messages WHERE type = 'ask' AND to_addr = 'owner' ORDER BY id")
      .all();
    return rows.map(parseMessageRow);
  }

  /** The criteria of a card and commit that pmv recorded as waiting for a release or an environment. */
  pmvWaitCriteria(card: string, commit: string): Set<number> {
    const rows = this.#db
      .query<{ criterion: number }, { card: string; commit: string }>(
        `SELECT criterion FROM pmv_waits
         WHERE card_id = $card AND commit_sha = $commit AND kind IN ('release', 'environment')`,
      )
      .all({ card, commit });
    return new Set(rows.map((r) => r.criterion));
  }

  /** Reads waits only while the specified failed verdict is current. */
  pmvWaits(card: string, commit: string, criteria: string) {
    return this.#db
      .query<
        { criterion: number; kind: "release" | "environment"; version: string },
        { card: string; commit: string; criteria: string }
      >(
        `SELECT w.criterion, kind, w.version
         FROM pmv_waits w
         JOIN pmv_verdicts v USING (card_id, commit_sha)
         WHERE w.card_id = $card AND w.commit_sha = $commit
           AND kind != 'dependency' AND v.verdict = 'FAIL' AND v.criteria = $criteria`,
      )
      .all({ card, commit, criteria });
  }

  /** The names of a project's list for one kind, sorted. */
  gapResources(project: string, kind: string): string[] {
    return this.#db
      .query<{ name: string }, { project: string; kind: string }>(
        "SELECT name FROM gap_resources WHERE project = $project AND kind = $kind ORDER BY name",
      )
      .all({ project, kind })
      .map((r) => r.name);
  }

  /** Every listed name of every project and kind, sorted. */
  allGapResources(): { project: string; kind: string; name: string }[] {
    return this.#db
      .query<{ project: string; kind: string; name: string }, []>(
        "SELECT project, kind, name FROM gap_resources ORDER BY project, kind, name",
      )
      .all();
  }

  /** Adds a name to a project's list for one kind; a name already there stays. True when it is new. */
  addGapResource(project: string, kind: string, name: string): boolean {
    return (
      this.#db
        .query(
          "INSERT OR IGNORE INTO gap_resources (project, kind, name) VALUES ($project, $kind, $name)",
        )
        .run({ project, kind, name }).changes > 0
    );
  }

  /** Deletes a name from a project's list for one kind. True when the row was there. */
  removeGapResource(project: string, kind: string, name: string): boolean {
    return (
      this.#db
        .query(
          "DELETE FROM gap_resources WHERE project = $project AND kind = $kind AND name = $name",
        )
        .run({ project, kind, name }).changes > 0
    );
  }

  /** The blocker with this id, or null. */
  getBlocker(id: number): BlockerRow | null {
    return (
      this.#db.query<BlockerRow, [number]>("SELECT * FROM blockers WHERE id = ?").get(id) ?? null
    );
  }

  /** Every blocker (closed ones too when `all`), oldest first; of one card when given. */
  listBlockers(opts: { card?: string; all?: boolean } = {}): BlockerRow[] {
    const memo = this.#passReads;
    let rows: BlockerRow[];
    if (memo === null || this.#db.inTransaction) {
      countStoreQuery("listBlockers", this.#directRead());
      rows = this.#db.query<BlockerRow, []>("SELECT * FROM blockers ORDER BY id").all();
    } else {
      rows = this.#passBlockers(memo).map((b) => ({ ...b }));
    }
    return rows.filter(
      (b) =>
        (opts.card === undefined || b.card === opts.card) &&
        (opts.all === true || b.state !== "closed"),
    );
  }

  /** How a direct read counts: inside a pass that remembers its reads, in or outside a transaction. */
  #directRead(): "guarded" | "live" | undefined {
    if (this.#passReads === null) return undefined;
    return this.#db.inTransaction ? "guarded" : "live";
  }

  /** Every blocker, oldest first, from the pass's read; the rows a write touched are read again. */
  #passBlockers(memo: PassReads): BlockerRow[] {
    if (memo.blockers === null) {
      countStoreQuery("listBlockers", "whole");
      memo.blockersMark = this.#touchedNow("blockers");
      const all = this.#db.query<BlockerRow, []>("SELECT * FROM blockers ORDER BY id").all();
      memo.blockers = new Map(all.map((b) => [b.id, b]));
      memo.blockersSorted = all;
      memo.blockersStale = false;
    } else if (memo.blockersStale) {
      memo.blockersStale = false;
      const { ids, mark } = this.#touched<number>("blockers", memo.blockersMark);
      memo.blockersMark = mark;
      if (ids.length > 0) {
        countStoreQuery("listBlockers");
        for (const id of ids) memo.blockers.delete(id);
        const rows = this.#db
          .query<BlockerRow, [string]>(
            "SELECT * FROM blockers WHERE id IN (SELECT value FROM json_each(?))",
          )
          .all(JSON.stringify(ids));
        for (const b of rows) memo.blockers.set(b.id, b);
        memo.blockersSorted = null;
      }
    }
    memo.blockersSorted ??= [...memo.blockers.values()].sort((a, b) => a.id - b.id);
    return memo.blockersSorted;
  }

  /** The state and holder of each need blocker, by its cause (`owner-need.<id>`). */
  needBlockerStates(): NeedBlockerState[] {
    return this.#wholeRead(
      "needBlockerStates",
      NEED_STATES,
      () =>
        this.#db
          .query<NeedBlockerState, []>(
            "SELECT cause, state, owner FROM blockers WHERE kind = 'need'",
          )
          .all(),
      () => this.#tableFingerprint("blockers", ["cause", "state", "owner"], "WHERE kind = 'need'"),
    ).map((r) => ({ ...r }));
  }

  /** The id of the ask that carries proposal `proposal`, found by the first line of its text only (the reason and the diff that follow are free text); null when none. */
  proposalAskId(proposal: number): number | null {
    return (
      this.#db
        .query<{ id: number }, [string]>(
          "SELECT id FROM messages WHERE type = 'ask' AND message_kind = 'card-proposal' AND substr(text, 1, instr(text || char(10), char(10)) - 1) LIKE ? ORDER BY id LIMIT 1",
        )
        .get(`% proposes a change to the text of % Proposal id: ${proposal}.`)?.id ?? null
    );
  }

  /** The messages that name this blocker: each delivery writes one whose text starts with its id. */
  countBlockerMessages(id: number): number {
    return (
      this.#db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM messages WHERE text LIKE ? AND message_kind IN ('blocker-tl', 'blocker-em')",
        )
        .get(`blocker ${id} on %`)?.n ?? 0
    );
  }

  /**
   * Opens a blocker with its first holder (`b.holder`, else the TL of its project) and the
   * deadline of that holder. A card with an open blocker of the same cause gets no second row:
   * that row is returned, `fresh` false. The insert is the first placement; every later change of
   * `state`, `substate`, `owner` or `deadline_at` is `moveBlocker`.
   */
  openBlocker(spec: NewBlocker): { readonly blocker: BlockerRow; readonly fresh: boolean } {
    return this.atomicallyNow(() => {
      const named = this.#answerableHolder(spec.holder ?? `tl:${spec.project}`);
      // Where no tech lead can exist, the lead's blocker is the chief of staff's from the start.
      const holder =
        named === `tl:${spec.project}` ? leadHolder(this.#standIn, spec.project) : named;
      const b: NewBlocker = { ...spec, holder };
      const open = this.#db
        .query<BlockerRow, [string, string]>(
          "SELECT * FROM blockers WHERE card = ? AND cause = ? AND state <> 'closed'",
        )
        .get(b.card, b.cause);
      if (open !== null) return { blocker: open, fresh: false };
      this.#checkNewBlocker(b);
      const id = this.#insertBlocker(b);
      this.appendEvent("blocker.opened", {
        blocker: id,
        card: b.card,
        project: b.project,
        cause: b.cause,
        remedy_kind: b.remedy_kind,
        kind: b.kind ?? "card",
        holder,
      });
      const blocker = this.getBlocker(id);
      if (blocker === null) throw new Error("blocker row vanished");
      return { blocker, fresh: true };
    });
  }

  /**
   * The holder to store. `tl:<project>`, `em` and `owner` stay. A holder that names a session
   * (by id or name) whose role `devd blocker answer` refuses becomes `em`, so no blocker waits
   * on a holder that cannot end its part.
   */
  #answerableHolder(holder: string): string {
    if (holder === "em" || holder === "owner" || holder.startsWith("tl:")) return holder;
    const row =
      this.getSession(holder) ?? this.listSessions().find((r) => r.name === holder) ?? null;
    return row === null || mayAnswerBlocker(row.role, this.operatorOn) ? holder : "em";
  }

  /** Throws when a new blocker has no remedy that its kind needs or a recheck that devd cannot run. */
  #checkNewBlocker(b: NewBlocker): void {
    if ((b.remedy_kind === "card-edit" || b.remedy_kind === "config") && b.remedy.trim() === "")
      throw new Error(`blocker ${b.cause}: the remedy is empty`);
    if (!blockerCheckReadable(b.recheck))
      throw new Error(`blocker ${b.cause}: the recheck is not a check that devd can run`);
  }

  /** The first placement of a blocker: its holder and the deadline of that holder. */
  #insertBlocker(b: NewBlocker): number {
    const holder = b.holder ?? `tl:${b.project}`;
    const now = this.#clock.now();
    return Number(
      this.#db
        .query(
          `INSERT INTO blockers (card, project, owner, state, substate, seq, kind, cause, detail,
             remedy_kind, remedy, recheck, stage, opened_at, deadline_at, fixture)
           VALUES ($card, $project, $owner, 'open', 'open', 1, $kind, $cause, $detail,
             $remedy_kind, $remedy, $recheck, $stage, $now, $deadline, $fixture)`,
        )
        .run({
          card: b.card,
          project: b.project,
          owner: holder,
          kind: b.kind ?? "card",
          cause: b.cause,
          detail: b.detail,
          remedy_kind: b.remedy_kind,
          remedy: b.remedy,
          recheck: b.recheck,
          stage: b.stage ?? null,
          now,
          deadline: now + blockerDeadlineMs(holder),
          fixture: b.fixture === true ? 1 : 0,
        }).lastInsertRowid,
    );
  }

  /**
   * The one writer of a blocker's `state`, `substate`, holder and deadline. It moves the blocker
   * to `substate` with `holder`, raises `seq`, gives the deadline of the holder when the holder
   * changes (none when it closes) and appends one `blocker.moved` event, in one transaction. A
   * call whose `expectedSeq` is not the stored `seq` changes nothing and returns the stored row.
   * A move outside the table of `blockerMoveAllowed` throws. `set` writes the comment id or the
   * answer, and `closing` the fact and kind of a close, in the same statement.
   */
  moveBlocker(
    id: number,
    expectedSeq: number,
    substate: BlockerSubstate,
    asked: string,
    cause: string,
    set: {
      readonly comment_id?: string;
      readonly answer?: string;
      readonly closing?: { readonly fact: string; readonly kind: BlockerClosingKind };
    } = {},
  ): BlockerRow {
    return this.atomicallyNow(() => {
      const holder = this.#answerableHolder(asked);
      const row = this.getBlocker(id);
      if (row === null) throw new Error(`blocker ${id} is unknown`);
      if (row.seq !== expectedSeq) return row;
      checkBlockerMove(row, substate, holder, set.closing !== undefined);
      const now = this.#clock.now();
      const closed = substate === "closed";
      const deadline = blockerDeadline(row, substate, holder, now);
      const res = this.#writeBlockerMove(
        { id, seq: expectedSeq, substate, holder, deadline, now },
        set,
      );
      if (res.changes !== 1) return row;
      this.appendEvent("blocker.moved", {
        blocker: id,
        card: row.card,
        from: `${row.state}/${row.substate}`,
        to: `${closed ? "closed" : "open"}/${substate}`,
        holder,
        previous: row.owner,
        deadline,
        cause,
      });
      const moved = this.getBlocker(id);
      if (moved === null) throw new Error(`blocker ${id} is unknown`);
      return moved;
    });
  }

  /** The one UPDATE of a blocker's place: only the row at `seq` changes. */
  #writeBlockerMove(
    at: {
      readonly id: number;
      readonly seq: number;
      readonly substate: BlockerSubstate;
      readonly holder: string;
      readonly deadline: number | null;
      readonly now: number;
    },
    set: {
      readonly comment_id?: string;
      readonly answer?: string;
      readonly closing?: { readonly fact: string; readonly kind: BlockerClosingKind };
    },
  ) {
    const closed = at.substate === "closed";
    return this.#db
      .query(
        `UPDATE blockers SET state = $state, substate = $substate, owner = $holder,
           deadline_at = $deadline, seq = seq + 1,
           comment_id = COALESCE($comment, comment_id), answer = COALESCE($answer, answer),
           closed_at = CASE WHEN $closed = 1 THEN $now ELSE closed_at END,
           closing_fact = CASE WHEN $closed = 1 THEN $fact ELSE closing_fact END,
           closing_kind = CASE WHEN $closed = 1 THEN $kind ELSE closing_kind END
         WHERE id = $id AND seq = $seq`,
      )
      .run({
        id: at.id,
        seq: at.seq,
        state: closed ? "closed" : "open",
        substate: at.substate,
        holder: at.holder,
        deadline: at.deadline,
        comment: set.comment_id ?? null,
        answer: set.answer ?? null,
        closed: closed ? 1 : 0,
        now: at.now,
        fact: set.closing?.fact ?? null,
        kind: set.closing?.kind ?? null,
      });
  }

  /** Writes the answer of the holder and moves the blocker to answered; false when it cannot. */
  answerBlocker(id: number, text: string): boolean {
    return this.atomicallyNow(() => {
      const b = this.getBlocker(id);
      if (
        b === null ||
        b.state !== "open" ||
        b.substate === "answered" ||
        b.owner.startsWith("tl:")
      )
        return false;
      this.moveBlocker(id, b.seq, "answered", b.owner, "answer", { answer: text });
      return true;
    });
  }

  /**
   * Hands an open blocker from the owner to the EM in one move, with a fresh EM deadline;
   * false when it is not open or not held by the owner.
   */
  handBlockerToEm(id: number): boolean {
    return this.atomicallyNow(() => {
      const b = this.getBlocker(id);
      if (b === null || b.state !== "open" || b.owner !== "owner") return false;
      return this.moveBlocker(id, b.seq, b.substate, "em", "hand").owner === "em";
    });
  }

  /**
   * Closes an open blocker with the fact that ended it; false when it was closed. One caller
   * of `moveBlocker`.
   */
  closeBlocker(id: number, fact: string, kind: BlockerClosingKind): boolean {
    return this.atomicallyNow(() => {
      const b = this.getBlocker(id);
      if (b === null || b.state === "closed") return false;
      const moved = this.moveBlocker(id, b.seq, "closed", b.owner, kind, {
        closing: { fact, kind },
      });
      if (moved.state !== "closed") return false;
      this.appendEvent("blocker.closed", {
        blocker: id,
        card: b.card,
        fact,
        kind,
        ...this.#cardIdentity(b.card),
      });
      return true;
    });
  }

  /**
   * The card text revision and the newest Engineer session id now, for the close event of a
   * blocker. `session` is null when the card has none. A part that cannot be read is left out.
   */
  #cardIdentity(card: string): { text_rev?: number; session?: string | null } {
    const out: { text_rev?: number; session?: string | null } = {};
    try {
      const rev = this.cardState(card)?.text_rev;
      if (rev !== undefined) out.text_rev = rev;
    } catch {}
    try {
      out.session = this.newestEngineerSession(card)?.session_id ?? null;
    } catch {}
    return out;
  }

  /** Counts one delivery of a blocker to the TL or the EM; throws past the bound. */
  countBlockerDelivery(id: number, to: "tl" | "em"): void {
    this.atomicallyNow(() => {
      const b = this.getBlocker(id);
      if (b === null) throw new Error(`no blocker ${id}`);
      if (to === "tl" && b.tl_deliveries >= BLOCKER_MAX_TL)
        throw new Error(`blocker ${id} was delivered to the TL ${BLOCKER_MAX_TL} times`);
      if (to === "em" && b.em_deliveries >= BLOCKER_MAX_EM)
        throw new Error(`blocker ${id} was delivered to the EM ${BLOCKER_MAX_EM} time`);
      this.#db
        .query(
          to === "tl"
            ? "UPDATE blockers SET tl_deliveries = tl_deliveries + 1 WHERE id = ?"
            : "UPDATE blockers SET em_deliveries = em_deliveries + 1 WHERE id = ?",
        )
        .run(id);
    });
  }

  /** Starts a pass of the key (a project's tick pass, or the poll's move stage); returns its number. */
  beginPass(passKey: string): number {
    return this.atomicallyNow(() => {
      this.#db
        .query(
          `INSERT INTO pass_seq (pass_key, seq) VALUES ($k, 1)
           ON CONFLICT (pass_key) DO UPDATE SET seq = seq + 1`,
        )
        .run({ k: passKey });
      return this.#passSeq(passKey);
    });
  }

  #passSeq(passKey: string): number {
    return (
      this.#db
        .query<{ seq: number }, [string]>("SELECT seq FROM pass_seq WHERE pass_key = ?")
        .get(passKey)?.seq ?? 0
    );
  }

  /**
   * Stores that a step failed for the card in the current pass of the key, with the same error as
   * the pass before: the run of passes grows by one. A card seen twice in one pass counts once. A
   * pass with no failure of the card (`endPass`) has removed the run. Returns the run.
   */
  noteCardFailure(passKey: string, card: string, stage: string, error: string): number {
    return this.atomicallyNow(() => {
      const seq = this.#passSeq(passKey);
      const prior = this.#db
        .query<{ streak: number; error: string; seen: number }, [string, string]>(
          "SELECT streak, error, seen FROM card_failures WHERE card = ? AND stage = ?",
        )
        .get(card, stage);
      let streak = 1;
      if (prior !== null && prior.error === error && prior.seen === seq) streak = prior.streak;
      else if (prior !== null && prior.error === error && prior.seen === seq - 1)
        streak = prior.streak + 1;
      this.#db
        .query(
          `INSERT INTO card_failures (pass_key, card, stage, streak, error, seen)
           VALUES ($passKey, $card, $stage, $streak, $error, $seq)
           ON CONFLICT (card, stage) DO UPDATE SET pass_key = $passKey, streak = $streak,
             error = $error, seen = $seq`,
        )
        .run({ passKey, card, stage, streak, error, seq });
      return streak;
    });
  }

  /** Ends a pass of the key: a failure that the pass did not meet again starts from none. */
  endPass(passKey: string): void {
    this.#db
      .query("DELETE FROM card_failures WHERE pass_key = $k AND seen < $seq")
      .run({ k: passKey, seq: this.#passSeq(passKey) });
  }

  /** The run of passes that failed for the card in this stage; 0 when none. */
  cardFailureStreak(card: string, stage: string): number {
    const row = this.#db
      .query<{ streak: number }, [string, string]>(
        "SELECT streak FROM card_failures WHERE card = ? AND stage = ?",
      )
      .get(card, stage);
    return row?.streak ?? 0;
  }

  /** The error text stored for the card in this stage; null when none. */
  cardFailureError(card: string, stage: string): string | null {
    const row = this.#db
      .query<{ error: string }, [string, string]>(
        "SELECT error FROM card_failures WHERE card = ? AND stage = ?",
      )
      .get(card, stage);
    return row?.error ?? null;
  }

  /**
   * The row of a card's own stage: the card as given; for a key, the row under its bare id (a
   * row from before the keys); for a bare id, the newest key that ends in it.
   */
  #stageRow(card: string): CardStageRow | null {
    const exact = this.#db.query("SELECT * FROM card_stage WHERE card = $card").get({ card });
    if (exact !== null) return CardStageRow.parse(exact);
    if (card.includes("_")) {
      const bare = trackerIdOf(card);
      if (bare === card) return null;
      const old = this.#db.query("SELECT * FROM card_stage WHERE card = $card").get({ card: bare });
      return old === null ? null : CardStageRow.parse(old);
    }
    const like = this.#db
      .query("SELECT * FROM card_stage WHERE card LIKE $like ESCAPE '\\' ORDER BY set_at DESC")
      .get({ like: `%\\_${card.replace(/[\\%_]/g, "\\$&")}` });
    return like === null ? null : CardStageRow.parse(like);
  }

  /** Joins each bare stage row into its namespaced twin, as migration 147 does; the joined cards. */
  joinStageRows(): string[] {
    return this.atomicallyNow(() => joinStageRows(this.#db, this.#clock.now()));
  }

  /** The stored row of a card's own stage; null for a card that has none. */
  cardStageRow(card: string): CardStageRow | null {
    return this.#stageRow(card);
  }

  /** The card's stage as a name for a blocker or a message; null for a card with no row. */
  cardStageLabel(card: string): string | null {
    const row = this.#stageRow(card);
    return row === null ? null : STAGE_LABEL[row.stage];
  }

  /** devd's own stage of a card: the stored one, `todo` for a card with no row. */
  cardStage(card: string): CardStage {
    return this.#stageRow(card)?.stage ?? "todo";
  }

  /** The cached tracker rows whose card is at one of `stages`; a card with no row is at `todo`. */
  trackerCardsAt(...stages: readonly CardStage[]): TrackerCardRow[] {
    const of = this.#ownLookup(
      this.#allCardStages().map((r): [string, CardStage] => [r.card, r.stage]),
    );
    return this.listTrackerCards().filter((c) => stages.includes(of(c) ?? "todo"));
  }

  /**
   * The cached tracker rows of cards that wait to start: at stage `todo`, last seen in the
   * tracker's ready state, and in scope. The count grants no start.
   */
  readyTrackerCards(): TrackerCardRow[] {
    const seen = this.#ownLookup(
      this.listCardTrackers().map((t): [string, string | null] => [t.card, t.observed_stage]),
    );
    return this.trackerCardsAt("todo").filter(
      (c) => seen(c) === "todo" && this.inScope(c.linear_id, c.connection),
    );
  }

  /**
   * Reads a value kept by card for a tracker row, in the workspace of the row's connection: the
   * value under the card key of that namespace. A bare row from before the keys counts only when
   * no key row has the id. A connection with no namespace reads the last row of the id.
   */
  #ownLookup<T>(rows: readonly [string, T][]): (c: TrackerCardRow) => T | undefined {
    const keyed = new Map<string, T>();
    const bare = new Map<string, T>();
    const anyKey = new Map<string, T>();
    for (const [card, value] of rows) {
      const id = trackerIdOf(card);
      if (id === card) bare.set(card, value);
      else {
        keyed.set(card, value);
        anyKey.set(id, value);
      }
    }
    return (c) => {
      const ns = this.#namespaces.get(c.connection);
      if (ns === undefined) return anyKey.get(c.linear_id) ?? bare.get(c.linear_id);
      const own = keyed.get(`${ns}_${c.linear_id}`);
      if (own !== undefined) return own;
      return anyKey.has(c.linear_id) ? undefined : bare.get(c.linear_id);
    };
  }

  /** The stored stage rows of the cards in scope, by card. */
  listCardStages(): CardStageRow[] {
    return this.#allCardStages().filter((r) => this.inScope(r.card));
  }

  /** Every stored stage row, by card, in scope or not. */
  #allCardStages(): CardStageRow[] {
    return z
      .array(CardStageRow)
      .parse(this.#db.query("SELECT * FROM card_stage ORDER BY card").all());
  }

  /**
   * Gives the store the scope rules of the config: the `owns` of each project, by the connection
   * the project uses. A reader asks `inScope`. A write never does: the tracker layer reads the
   * item from the tracker for that.
   */
  useScope(config: StoreConfig | undefined): void {
    this.#scope = scopeRulesOf(config);
    this.#idKeys = idKeysOf(config);
    this.#namespaces = namespacesOfConnections(config);
  }

  #namespaces: ReadonlyMap<string, string> = new Map();

  #idKeys: ReadonlySet<string> = new Set();

  #scope: ReadonlyMap<string, readonly Owns[]>;

  /**
   * True when the last read of the card showed it in the scope of a project of its connection.
   * A card that was not read since the scope was kept, or was never read, is outside.
   */
  inScope(card: string, connection?: string): boolean {
    for (const row of this.trackerCardRowsById(trackerIdOf(card))) {
      if (connection !== undefined && row.connection !== connection) continue;
      if (row.item == null) continue;
      const item = ScopeItemJson.safeParse(JSON.parse(row.item));
      if (item.success && this.scopeAllows(row.connection, item.data)) return true;
    }
    return false;
  }

  /** True when the item is in the scope `owns` of one project. */
  ownsAllows(owns: Owns | undefined, item: ScopeItem): boolean {
    return inScope(owns, item);
  }

  /** True when the item is in the scope of a project of the connection, as the config set it. */
  scopeAllows(connection: string, item: ScopeItem): boolean {
    return (this.#scope.get(connection) ?? []).some((owns) => inScope(owns, item));
  }

  /**
   * The one writer of `card_stage`. The row changes only when the card's stage is `from`, in one
   * transaction with its `card.moved` event, and the tracker row of the card is created with it.
   * When the row has moved on, nothing is written and the real stage comes back with
   * `changed: false`; so it is for a card already at `to`. `extra` adds fields to the event, such as the connection and the actor.
   */
  setCardStage(
    card: string,
    from: CardStage,
    to: CardStage,
    cause: string,
    extra: Readonly<Record<string, z.core.util.JSONType>> = {},
  ): { readonly changed: boolean; readonly stage: CardStage } {
    return this.atomicallyNow(() => {
      const row = this.#stageRow(card);
      const key = row?.card ?? card;
      const current = row?.stage ?? "todo";
      // A card with no row is at `todo`; naming `todo` for it stores the row and sends the stage.
      if (current !== from || (from === to && row !== null)) {
        return { changed: false, stage: current };
      }
      const at = this.#clock.now();
      this.#db
        .query(
          `INSERT INTO card_stage (card, stage, seq, set_at) VALUES ($card, $stage, $seq, $at)
           ON CONFLICT (card) DO UPDATE SET stage = excluded.stage, seq = excluded.seq,
             set_at = excluded.set_at`,
        )
        .run({ card: key, stage: to, seq: (row?.seq ?? 0) + 1, at });
      this.#db
        .query("INSERT OR IGNORE INTO card_tracker (card, drift) VALUES ($card, 0)")
        .run({ card: key });
      this.appendEvent("card.moved", { ...extra, card: key, state: to, from, cause });
      return { changed: true, stage: to };
    });
  }

  /** The tracker row of a card: what devd wrote, what it last observed and the drift. */
  cardTrackerRow(card: string): CardTrackerRow | null {
    const exact = this.#db.query("SELECT * FROM card_tracker WHERE card = $card").get({ card });
    if (exact !== null) return CardTrackerRow.parse(exact);
    const key = this.#stageRow(card)?.card;
    if (key === undefined || key === card) return null;
    const row = this.#db.query("SELECT * FROM card_tracker WHERE card = $card").get({ card: key });
    return row === null ? null : CardTrackerRow.parse(row);
  }

  /** Every tracker row, by card. */
  listCardTrackers(): CardTrackerRow[] {
    return z
      .array(CardTrackerRow)
      .parse(this.#db.query("SELECT * FROM card_tracker ORDER BY card").all());
  }

  /**
   * The only writer of `written_stage`: the stage the projection sent, or `backlog` for a card
   * returned to the backlog. The observation is left alone.
   */
  setWrittenStage(card: string, written: WrittenStage): void {
    this.atomicallyNow(() => {
      // The row sits under the key the stage row has, which a row from before the keys keeps bare.
      const key = this.#stageRow(card)?.card ?? card;
      this.#db
        .query(
          `INSERT INTO card_tracker (card, written_stage, drift) VALUES ($card, $written, 0)
           ON CONFLICT (card) DO UPDATE SET written_stage = excluded.written_stage`,
        )
        .run({ card: key, written });
    });
  }

  /**
   * The only writer of `observed_stage`, `observed_at` and `drift`: what a tracker read showed
   * for the card. A stage that differs from `written_stage` records one `card.drift` event and
   * adds 1 to `drift`; one that agrees sets `drift` to 0. A card that devd never wrote has no
   * drift. A `canceled` that devd did not write is a person's cancel: it sets the stage to
   * `canceled` with the cause `observed-cancel` and needs no send. A read that shows Todo for a
   * stored `backlog` card, or Backlog for a stored `todo` card, that the tracker was last sent at
   * its stored stage, is a person's move between two not-started stages: the stage follows it
   * (cause `observed-todo` or `observed-backlog`), with no drift and no send. A card with a live
   * Engineer session is not adopted. Any other drift never changes the stage.
   */
  observeCardStage(card: string, observed: ObservedStage): { readonly drift: boolean } {
    return this.atomicallyNow(() => {
      const at = this.#clock.now();
      const row = this.cardTrackerRow(card);
      const stageRow = this.#stageRow(card);
      const key = stageRow?.card ?? card;
      const written = row?.written_stage ?? null;
      const stored = stageRow?.stage ?? "todo";
      const adopted = this.#adoptedMove(key, stored, written, observed);
      if (adopted !== null) {
        this.setCardStage(key, stored, adopted.to, adopted.cause, { actor: "observed" });
        this.#upsertObserved(key, adopted.to, at, adopted.to, 0, null);
        return { drift: false };
      }
      if (written === null || written === observed) {
        this.#upsertObserved(key, observed, at, written, 0, null);
        return { drift: false };
      }
      return this.#recordDrift(key, stored, written, observed, row, at);
    });
  }

  /**
   * The one-time stage backfill of a card that the tracker read once (`observed`). A stored open
   * stage (todo, in_progress, in_review) with a Done or Canceled read takes that stage with the
   * cause `backfill`; `written_stage` is set to it, so the projection sends nothing. Any other read
   * leaves the stage alone and records only the observation, with no drift: `written_stage` stays
   * (the stored stage for a card devd never wrote for), so the projection sends nothing then
   * either. A later read of the card counts its drift as usual. One transaction.
   */
  backfillCardStage(card: string, observed: ObservedStage): { readonly changed: boolean } {
    return this.atomicallyNow(() => {
      const at = this.#clock.now();
      const stageRow = this.#stageRow(card);
      const key = stageRow?.card ?? card;
      const stored = stageRow?.stage ?? "todo";
      const open = stored === "todo" || stored === "in_progress" || stored === "in_review";
      if (open && (observed === "done" || observed === "canceled")) {
        this.#upsertObserved(key, observed, at, observed, 0, null);
        const set = this.setCardStage(key, stored, observed, "backfill", { actor: "backfill" });
        return { changed: set.changed };
      }
      const written = this.cardTrackerRow(key)?.written_stage ?? stored;
      this.#upsertObserved(key, observed, at, written, 0, null);
      return { changed: false };
    });
  }

  #recordDrift(
    key: string,
    stored: CardStage,
    written: WrittenStage,
    observed: ObservedStage,
    row: ReturnType<Store["cardTrackerRow"]>,
    at: number,
  ): { readonly drift: boolean } {
    // Reads of one disagreement count once: the same stage seen again, with nothing written
    // since, is the drift already recorded. A send that works shows the stage again and resets it.
    if (row !== null && row.drift > 0 && row.observed_stage === observed) {
      this.#upsertObserved(key, observed, at, written, row.drift, row.drift_since);
      return { drift: false };
    }
    const drift = (row?.drift ?? 0) + 1;
    this.#upsertObserved(key, observed, at, written, drift, row?.drift_since ?? at);
    this.appendEvent("card.drift", {
      card: key,
      stage: stored,
      written,
      observed,
    });
    return { drift: true };
  }

  /** The stage a person's move outside devd sets, with its cause, or null when none applies. */
  #adoptedMove(
    card: string,
    stored: CardStage,
    written: WrittenStage | null,
    observed: ObservedStage,
  ): { readonly to: CardStage; readonly cause: string } | null {
    if (observed === "canceled" && written !== "canceled") {
      return { to: "canceled", cause: "observed-cancel" };
    }
    const to = personsMove(stored, written, observed);
    if (to === null || this.#hasLiveEngineer(card)) return null;
    return { to, cause: `observed-${to}` };
  }

  #hasLiveEngineer(card: string): boolean {
    return this.liveSessions().some((s) => s.role === "engineer" && s.card_id === card);
  }

  #upsertObserved(
    card: string,
    observed: ObservedStage,
    at: number,
    written: WrittenStage | null,
    drift: number,
    driftSince: number | null,
  ): void {
    this.#db
      .query(
        `INSERT INTO card_tracker (card, written_stage, observed_stage, observed_at, drift, drift_since)
         VALUES ($card, $written, $observed, $at, $drift, $since)
         ON CONFLICT (card) DO UPDATE SET observed_stage = excluded.observed_stage,
           observed_at = excluded.observed_at, drift = excluded.drift,
           drift_since = excluded.drift_since, written_stage = excluded.written_stage`,
      )
      .run({ card, written, observed, at, drift, since: driftSince });
  }

  /** Every gap row, oldest first. */
  listGaps(): GapRow[] {
    return this.#db
      .query<GapRaw, []>("SELECT * FROM gaps ORDER BY id")
      .all()
      .map((r) => ({
        ...r,
        cards: z.array(z.string()).parse(JSON.parse(r.cards)),
        finding: r.finding === null ? null : Finding.parse(JSON.parse(r.finding)),
      }));
  }

  /** Writes a gap row: a new one when it has no id. Returns the id. */
  saveGap(g: Omit<GapRow, "id" | "finding"> & { id?: number; finding?: Finding | null }): number {
    if (g.id === undefined)
      return Number(
        this.#db
          .query(
            `INSERT INTO gaps (project, cause_kind, resource, state, cards, count_at_report, waiting_at, landed_at, finding)
             VALUES ($project, $cause_kind, $resource, $state, $cards, $count_at_report, $waiting_at, $landed_at, $finding)`,
          )
          .run({
            project: g.project,
            cause_kind: g.cause_kind,
            resource: g.resource,
            state: g.state,
            cards: JSON.stringify(g.cards),
            count_at_report: g.count_at_report,
            waiting_at: g.waiting_at,
            landed_at: g.landed_at,
            finding: g.finding == null ? null : JSON.stringify(g.finding),
          }).lastInsertRowid,
      );
    this.#db
      .query(
        `UPDATE gaps SET state = $state, cards = $cards, count_at_report = $count_at_report,
           waiting_at = $waiting_at, landed_at = $landed_at WHERE id = $id`,
      )
      .run({
        id: g.id,
        state: g.state,
        cards: JSON.stringify(g.cards),
        count_at_report: g.count_at_report,
        waiting_at: g.waiting_at,
        landed_at: g.landed_at,
      });
    return g.id;
  }

  /** Records one change of a gap; returns its id. */
  addGapChange(
    gap: number,
    change: GapChangeRow["change"],
    by: string,
    detail: Record<string, z.core.util.JSONType>,
  ): number {
    return Number(
      this.#db
        .query(
          "INSERT INTO gap_changes (gap_id, change, at, by, detail) VALUES ($gap, $change, $at, $by, $detail)",
        )
        .run({ gap, change, at: this.#clock.now(), by, detail: JSON.stringify(detail) })
        .lastInsertRowid,
    );
  }

  /** The changes of one gap, or of all gaps, oldest first. */
  gapChanges(gap?: number): GapChangeRow[] {
    return this.#db
      .query<GapChangeRaw, { gap: number | null }>(
        "SELECT * FROM gap_changes WHERE $gap IS NULL OR gap_id = $gap ORDER BY id",
      )
      .all({ gap: gap ?? null })
      .map((r) => ({ ...r, detail: z.record(z.string(), z.json()).parse(JSON.parse(r.detail)) }));
  }

  /** Every stored verdict, oldest first: one for each card and commit. */
  allPmvVerdicts(): PmvVerdictRow[] {
    return z
      .array(PmvVerdictRow)
      .parse(this.#db.query("SELECT * FROM pmv_verdicts ORDER BY at, rowid").all());
  }

  /** The newest verdict of each card that has one, by its time. */
  newestPmvVerdicts(): PmvVerdictRow[] {
    return z.array(PmvVerdictRow).parse(
      this.#db
        .query(
          `SELECT v.* FROM pmv_verdicts v WHERE v.rowid =
             (SELECT w.rowid FROM pmv_verdicts w WHERE w.card_id = v.card_id
              ORDER BY w.at DESC, w.rowid DESC LIMIT 1)`,
        )
        .all(),
    );
  }

  getPmvVerdict(card: string, commit: string): PmvVerdictRow | null {
    const row = this.#db
      .query("SELECT * FROM pmv_verdicts WHERE card_id = $card AND commit_sha = $commit")
      .get({ card, commit });
    return row === null ? null : PmvVerdictRow.parse(row);
  }

  /**
   * Holds a card's post-merge check on `dependency`; true when this call wrote the hold. A
   * verdict stored for the same commit goes: a held card must not look checked. A `landing`
   * that is not the card's newest `seq` writes nothing.
   */
  holdPmv(
    row: { card_id: string; commit_sha: string; dependency: string },
    landing?: number,
  ): boolean | Superseded {
    const r = PmvHoldRow.pick({ card_id: true, commit_sha: true, dependency: true }).parse(row);
    return this.#db
      .transaction((): boolean | Superseded => {
        if (this.landingSuperseded(r.card_id, landing)) return { superseded: true };
        const written =
          this.#db
            .query(
              `INSERT OR IGNORE INTO pmv_waits
              (card_id, commit_sha, criterion, kind, version, at, dependency)
             VALUES ($card_id, $commit_sha, 0, 'dependency', '', $at, $dependency)`,
            )
            .run({ ...r, at: this.#clock.now() }).changes === 1;
        this.#db
          .query("DELETE FROM pmv_verdicts WHERE card_id = $card_id AND commit_sha = $commit_sha")
          .run({ card_id: r.card_id, commit_sha: r.commit_sha });
        this.#db
          .query(
            "DELETE FROM pmv_waits WHERE card_id = $card AND commit_sha = $commit AND kind != 'dependency'",
          )
          .run({ card: r.card_id, commit: r.commit_sha });
        return written;
      })
      .immediate();
  }

  /** Every hold, in card id order. */
  listPmvHolds(): PmvHoldRow[] {
    const rows = this.#db
      .query(
        "SELECT card_id, commit_sha, dependency, at AS held_at, claimed_by, claimed_at FROM pmv_waits WHERE kind = 'dependency' ORDER BY card_id, commit_sha",
      )
      .all();
    return z.array(PmvHoldRow).parse(rows);
  }

  /** The card's hold, or null. */
  getPmvHold(card: string): PmvHoldRow | null {
    const row = this.#db
      .query(
        "SELECT card_id, commit_sha, dependency, at AS held_at, claimed_by, claimed_at FROM pmv_waits WHERE card_id = $card AND kind = 'dependency'",
      )
      .get({ card });
    return row === null ? null : PmvHoldRow.parse(row);
  }

  /**
   * Claims a hold for `owner`: true when it had no claim, or its claim was not renewed for
   * `staleMs`. The check and the write are one statement, so two callers never both win.
   */
  claimPmvHold(card: string, commit: string, owner: string, staleMs: number): boolean {
    const now = this.#clock.now();
    return (
      this.#db
        .query(
          `UPDATE pmv_waits SET claimed_by = $owner, claimed_at = $now
           WHERE card_id = $card AND commit_sha = $commit AND kind = 'dependency'
             AND (claimed_at IS NULL OR claimed_at <= $stale)`,
        )
        .run({ owner, now, card, commit, stale: now - staleMs }).changes === 1
    );
  }

  /** Renews the claim; true only for the claim owner. */
  renewPmvHold(card: string, commit: string, owner: string): boolean {
    return (
      this.#db
        .query(
          `UPDATE pmv_waits SET claimed_at = $now
           WHERE card_id = $card AND commit_sha = $commit AND kind = 'dependency' AND claimed_by = $owner`,
        )
        .run({ now: this.#clock.now(), card, commit, owner }).changes === 1
    );
  }

  /** Ends the hold; true only for the claim owner. */
  clearPmvHold(card: string, commit: string, owner: string): boolean {
    return (
      this.#db
        .query(
          "DELETE FROM pmv_waits WHERE card_id = $card AND commit_sha = $commit AND kind = 'dependency' AND claimed_by = $owner",
        )
        .run({ card, commit, owner }).changes === 1
    );
  }

  /**
   * Each merged card with a landing: its repo, its landing commit and the stored verdict
   * for that commit (null when none), in card id order.
   */
  mergedLandings(): MergedLanding[] {
    const rows = this.#db
      .query(
        `SELECT c.card_id AS card_id, c.repo AS repo, l.commit_sha AS commit_sha,
                v.verdict AS verdict, v.criteria AS criteria
         FROM cards c
         JOIN ship_landings l ON l.card_id = c.card_id
         LEFT JOIN pmv_verdicts v ON v.card_id = c.card_id AND v.commit_sha = l.commit_sha
         WHERE c.merge_time IS NOT NULL
         ORDER BY c.card_id`,
      )
      .all();
    return z.array(MergedLanding).parse(rows);
  }

  /**
   * Records a card's worktree. A row of the same card, machine and repo at the same path is
   * kept; a retained record marks it retained. A row at another path is replaced, since the
   * newest record is the worktree the newest session uses. A `worktree.replaced` event then
   * names the old path; its directory is not touched.
   */
  recordWorktree(row: WorktreeRow): void {
    const { clone_root, retained, repo_key, ...r } = WorktreeRow.parse(row);
    const key = repo_key ?? "";
    // The write lock is taken first: a deferred read-then-write fails with SQLITE_BUSY when a
    // peer commits in between, and the new worktree would be left without a row.
    this.atomicallyNow(() => {
      const found = this.#db
        .query(
          "SELECT path FROM worktrees WHERE card_id = $card AND machine = $machine AND repo_key = $key",
        )
        .get({ card: r.card_id, machine: r.machine, key });
      const old = z.strictObject({ path: z.string() }).nullable().parse(found)?.path;
      if (old === r.path) {
        if (retained === true)
          this.#db
            .query(`UPDATE worktrees SET retained = 1, clone_root = $root, branch = $branch
            WHERE card_id = $card AND machine = $machine AND repo_key = $key`)
            .run({
              root: clone_root ?? null,
              branch: r.branch,
              card: r.card_id,
              machine: r.machine,
              key,
            });
        return;
      }
      this.#db
        .query(
          `INSERT OR REPLACE INTO worktrees (card_id, machine, path, branch, created_at,
            clone_root, retained, repo_key)
           VALUES ($card_id, $machine, $path, $branch, $created_at, $clone_root, $retained,
            $repo_key)`,
        )
        .run({
          ...r,
          clone_root: clone_root ?? null,
          retained: retained === true ? 1 : 0,
          repo_key: key,
        });
      if (old !== undefined)
        this.appendEvent("worktree.replaced", {
          card: r.card_id,
          machine: r.machine,
          repo_key: key,
          old_path: old,
          path: r.path,
        });
    });
  }

  /**
   * Records a machine's power state, replacing its earlier record. A state other than
   * `stopping` also ends the stopper's claim: a claim exists only with a `stopping` record.
   */
  /** Idle time of `alias` is kept this long. */
  static readonly IDLE_KEEP_MS = 24 * 60 * 60_000;

  /**
   * Adds one stretch of counted idle time. In the same transaction it deletes the rows of any
   * alias that ended 24 h or more ago, so a failed insert deletes nothing.
   */
  addIdleInterval(alias: string, fromMs: number, toMs: number): void {
    const cutoff = this.#clock.now() - Store.IDLE_KEEP_MS;
    this.atomicallyNow(() => {
      this.#db.query("DELETE FROM machine_idle_intervals WHERE to_ms <= $cutoff").run({ cutoff });
      this.#db
        .query(
          "INSERT INTO machine_idle_intervals (alias, from_ms, to_ms) VALUES ($alias, $from, $to)",
        )
        .run({ alias, from: fromMs, to: toMs });
    });
  }

  /** The end of the latest counted idle stretch of `alias`; null when there is none. */
  latestIdleEnd(alias: string): number | null {
    const row = this.#db
      .query<{ t: number | null }, { alias: string }>(
        "SELECT MAX(to_ms) AS t FROM machine_idle_intervals WHERE alias = $alias",
      )
      .get({ alias });
    return row?.t ?? null;
  }

  /** Minutes `alias` was idle between `sinceMs` and `nowMs`; a stretch is cut to the window. */
  idleMinutes(alias: string, sinceMs: number, nowMs: number): number {
    const row = this.#db
      .query<{ ms: number | null }, { alias: string; since: number; now: number }>(
        `SELECT SUM(MIN(to_ms, $now) - MAX(from_ms, $since)) AS ms
         FROM machine_idle_intervals
         WHERE alias = $alias AND to_ms > $since AND from_ms < $now`,
      )
      .get({ alias, since: sinceMs, now: nowMs });
    return (row?.ms ?? 0) / 60_000;
  }

  setMachinePower(row: MachinePowerRow): void {
    const r = MachinePowerRow.parse(row);
    this.atomically(() => {
      this.#db
        .query(
          `INSERT INTO machine_power (machine, state, changed_at, idle_polls, idle_since, busy_at)
           VALUES ($machine, $state, $changed_at, $idle_polls, $idle_since, $busy_at)
           ON CONFLICT (machine) DO UPDATE SET state = excluded.state,
             changed_at = excluded.changed_at, idle_polls = excluded.idle_polls,
             idle_since = excluded.idle_since, busy_at = excluded.busy_at`,
        )
        .run({ ...r, idle_since: r.idle_since ?? null, busy_at: r.busy_at ?? null });
      if (r.state !== "stopping")
        this.#db
          .query("DELETE FROM machine_stops WHERE machine = $machine")
          .run({ machine: r.machine });
    });
  }

  /**
   * Records `stopping` for the stopper that holds the sessions lock, in one transaction with
   * the check that nothing changed: the record is still the `running` one the stopper saw,
   * and no spawn holds an intent on the machine.
   */
  beginMachineStop(req: {
    seen: MachinePowerRow;
    stopper: string;
    lease_until: number;
  }): BeginStop {
    const { seen } = req;
    return this.atomically((): BeginStop => {
      const now = this.getMachinePower(seen.machine);
      if (now?.state !== "running" || now.changed_at !== seen.changed_at) return "changed";
      if (this.activeSpawnIntents(seen.machine).length > 0) return "spawn-in-flight";
      this.setMachinePower({ ...now, state: "stopping", changed_at: this.#clock.now() });
      this.#db
        .query(
          `INSERT INTO machine_stops (machine, stopper, lease_until, ended_at)
           VALUES ($machine, $stopper, $lease_until, NULL)
           ON CONFLICT (machine) DO UPDATE SET stopper = excluded.stopper,
             lease_until = excluded.lease_until, ended_at = NULL`,
        )
        .run({
          machine: seen.machine,
          stopper: req.stopper,
          lease_until: req.lease_until,
        });
      return "marked";
    });
  }

  /** The claim of the stopper that owns a `stopping` machine; null when there is none. */
  getMachineStop(machine: string): MachineStopRow | null {
    const row = this.#db
      .query("SELECT * FROM machine_stops WHERE machine = $machine")
      .get({ machine });
    return row === null ? null : MachineStopRow.parse(row);
  }

  /** Records that the stopper's stop call ended without effect. False when it no longer owns. */
  markMachineStopEnded(machine: string, stopper: string): boolean {
    const res = this.#db
      .query(
        `UPDATE machine_stops SET ended_at = $at
         WHERE machine = $machine AND stopper = $stopper AND ended_at IS NULL`,
      )
      .run({ machine, stopper, at: this.#clock.now() });
    return res.changes > 0;
  }

  /**
   * Replaces a `stopping` record with `next` and ends the claim, only while the record is
   * still `stopping` and its claim is the one the caller names (`null`: no claim). A caller
   * whose claim is gone or replaced changes nothing and gets false.
   */
  resolveMachineStop(machine: string, stopper: string | null, next: MachinePowerRow): boolean {
    return this.atomically(() => {
      if (this.getMachinePower(machine)?.state !== "stopping") return false;
      if ((this.getMachineStop(machine)?.stopper ?? null) !== stopper) return false;
      this.setMachinePower(next);
      return true;
    });
  }

  /**
   * Records that a spawn has chosen `machine` and has not yet written its row. Refused when
   * the machine is recorded `stopping`. The intent lapses after `ttlMs` when no one removes it.
   * It reads and then writes, and two spawns run it at once, so it takes the write lock first:
   * a plain transaction fails at once, whatever the busy timeout, when a peer commits between.
   */
  addSpawnIntent(id: string, machine: string, ttlMs: number): boolean {
    return this.atomicallyNow(() => {
      if (this.getMachinePower(machine)?.state === "stopping") return false;
      this.#db
        .query(
          `INSERT OR REPLACE INTO spawn_intents (id, machine, expires_at)
           VALUES ($id, $machine, $expires_at)`,
        )
        .run({ id, machine, expires_at: this.#clock.now() + ttlMs });
      return true;
    });
  }

  removeSpawnIntent(id: string): void {
    this.#db.query("DELETE FROM spawn_intents WHERE id = $id").run({ id });
  }

  /** The ids of the spawn intents on a machine that have not lapsed. */
  activeSpawnIntents(machine: string): string[] {
    const rows = this.#db
      .query(
        "SELECT id FROM spawn_intents WHERE machine = $machine AND expires_at > $now ORDER BY id",
      )
      .all({ machine, now: this.#clock.now() });
    return z
      .array(z.strictObject({ id: z.string() }))
      .parse(rows)
      .map((r) => r.id);
  }

  getMachinePower(machine: string): MachinePowerRow | null {
    const row = this.#db
      .query("SELECT * FROM machine_power WHERE machine = $machine")
      .get({ machine });
    return row === null ? null : readMachinePower(row);
  }

  /** Drops the power record and any stop claim of a machine that left the config. */
  deleteMachinePower(machine: string): void {
    this.atomically(() => {
      this.#db.query("DELETE FROM machine_stops WHERE machine = $machine").run({ machine });
      this.#db.query("DELETE FROM machine_power WHERE machine = $machine").run({ machine });
    });
  }

  /** Every recorded machine, ordered by machine. */
  listMachinePower(): MachinePowerRow[] {
    const rows = this.#db.query("SELECT * FROM machine_power ORDER BY machine").all();
    return rows.map(readMachinePower);
  }

  /** Adds an unused handoff, stamped with the injected clock. */
  createHandoff(row: Omit<HandoffRow, "created_at" | "used_at">): void {
    const r = HandoffRow.omit({ created_at: true, used_at: true }).parse(row);
    this.#db
      .query(
        `INSERT INTO handoffs (handoff_id, card_id, session_id, attempt, form, event_id,
          created_at)
         VALUES ($handoff_id, $card_id, $session_id, $attempt, $form, $event_id, $at)`,
      )
      .run({ ...r, at: this.#clock.now() });
  }

  getHandoff(handoffId: string): HandoffRow | null {
    const row = this.#db
      .query("SELECT * FROM handoffs WHERE handoff_id = $id")
      .get({ id: handoffId });
    return row === null ? null : HandoffRow.parse(row);
  }

  /** The card's newest handoff, used or not, or null when it has none. */
  latestHandoff(card: string): HandoffRow | null {
    const row = this.#db
      .query("SELECT * FROM handoffs WHERE card_id = $card ORDER BY rowid DESC LIMIT 1")
      .get({ card });
    return row === null ? null : HandoffRow.parse(row);
  }

  /**
   * Marks the handoff used. Returns false, and changes nothing, when it is unknown or was
   * already used: the check and the write are one statement.
   */
  useHandoff(handoffId: string): boolean {
    const res = this.#db
      .query("UPDATE handoffs SET used_at = $at WHERE handoff_id = $id AND used_at IS NULL")
      .run({ id: handoffId, at: this.#clock.now() });
    return res.changes === 1;
  }

  /** The card's primary worktree on the machine: the '' row, else the first in membership order. */
  getWorktree(card: string, machine: string): WorktreeRow | null {
    const row = this.#db.query(`${WORKTREES_IN_ORDER} LIMIT 1`).get({ card, machine });
    return row === null ? null : worktreeRowOf(row);
  }

  /** The row of any card that holds this path on the machine, or null. */
  worktreeAtPath(machine: string, path: string): WorktreeRow | null {
    const row = this.#db
      .query("SELECT * FROM worktrees WHERE machine = $machine AND path = $path LIMIT 1")
      .get({ machine, path });
    return row === null ? null : worktreeRowOf(row);
  }

  /** Every worktree of the card on the machine, the primary first, in membership order. */
  worktreesOf(card: string, machine: string): WorktreeRow[] {
    return this.#db.query(WORKTREES_IN_ORDER).all({ card, machine }).map(worktreeRowOf);
  }

  /**
   * Replaces the card's membership: the repos it changes, in order. Refuses a key or a
   * position given twice, and two keys of one clone. Clone roots are compared as normalized
   * absolute paths; a clone can be on another machine, so the caller resolves symlinks there.
   * After the card's first review verdict the membership may only grow: a wider one is
   * accepted and the earlier verdicts no longer count, so review runs again over every repo.
   * The same membership again is accepted; a narrower or different one is refused.
   * A refusal writes nothing.
   */
  setCardRepos(card: string, repos: readonly CardRepoEntry[]): Result<void, CardReposError> {
    const entries = z
      .array(CardRepoEntry)
      .parse(repos)
      .map((e, i) => ({ ...e, position: e.position ?? i }));
    const keys = new Set<string>();
    const positions = new Set<number>();
    const clones = new Map<string, string>();
    for (const e of entries) {
      if (keys.has(e.repo_key)) return err({ kind: "duplicate-key", repo_key: e.repo_key });
      if (positions.has(e.position)) {
        return err({ kind: "duplicate-position", position: e.position });
      }
      const root = resolve(e.clone_root);
      const other = clones.get(root);
      if (other !== undefined) {
        return err({
          kind: "same-clone",
          clone_root: e.clone_root,
          repo_keys: [other, e.repo_key],
        });
      }
      keys.add(e.repo_key);
      positions.add(e.position);
      clones.set(root, e.repo_key);
    }
    const next = [...entries].sort((a, b) => a.position - b.position).map((e) => e.repo_key);
    const fixed = this.#db
      .transaction((): boolean => {
        const change = this.#reviewedChange(card, entries, next);
        if (change === "same") return false;
        if (change === "refused") return true;
        if (change === "widened") {
          const through = this.#db
            .query("SELECT MAX(id) AS id FROM review_verdicts WHERE card_id = $card")
            .get({ card });
          this.appendEvent("review.voided", {
            card,
            through_id: z.strictObject({ id: z.number() }).parse(through).id,
          });
        }
        this.#db.query("DELETE FROM card_repos WHERE card_id = $card").run({ card });
        const insert = this.#db.query(
          "INSERT INTO card_repos (card_id, position, repo_key) VALUES ($card, $position, $key)",
        );
        for (const e of entries) insert.run({ card, position: e.position, key: e.repo_key });
        return false;
      })
      .immediate();
    return fixed ? err({ kind: "after-verdict", card }) : ok(undefined);
  }

  /**
   * How a new membership relates to the card's reviewed one. "open": no verdict yet, any
   * membership stands. "same": nothing changes. "widened": it keeps the order and adds repos.
   * A card with no membership has the one repo it was spawned in: that repo must come first.
   */
  #reviewedChange(
    card: string,
    entries: readonly (CardRepoEntry & { position: number })[],
    next: readonly string[],
  ): "open" | "same" | "widened" | "refused" {
    const reviewed =
      this.#db.query("SELECT 1 FROM review_verdicts WHERE card_id = $card LIMIT 1").get({
        card,
      }) !== null;
    if (!reviewed) return "open";
    const now = this.cardRepos(card);
    if (now.join("\n") === next.join("\n")) return "same";
    const first = [...entries].sort((x, y) => x.position - y.position)[0];
    const keeps =
      now.length > 0
        ? now.every((k, i) => next[i] === k)
        : first !== undefined && this.#spawnedIn(card, first);
    return keeps ? "widened" : "refused";
  }

  /** True when the card's one-repo spawn was in this repo: by session repo key or by clone. */
  #spawnedIn(card: string, repo: CardRepoEntry): boolean {
    const byKey = this.#db
      .query(
        "SELECT 1 FROM sessions WHERE role = 'engineer' AND card_id = $card AND repo_key = $key LIMIT 1",
      )
      .get({ card, key: repo.repo_key });
    if (byKey !== null) return true;
    const clones = this.#db
      .query("SELECT clone_root FROM worktrees WHERE card_id = $card AND repo_key = ''")
      .all({ card });
    const want = resolve(repo.clone_root);
    return z
      .array(z.strictObject({ clone_root: z.string().nullable() }))
      .parse(clones)
      .some((c) => c.clone_root !== null && resolve(c.clone_root) === want);
  }

  /** The repo keys of the card in position order. Empty for a one-repo card. */
  cardRepos(card: string): string[] {
    const rows = this.#db
      .query("SELECT repo_key FROM card_repos WHERE card_id = $card ORDER BY position")
      .all({ card });
    return z
      .array(z.strictObject({ repo_key: z.string() }))
      .parse(rows)
      .map((r) => r.repo_key);
  }

  /** Every recorded worktree, oldest first. */
  listWorktrees(): WorktreeRow[] {
    const rows = this.#db
      .query("SELECT * FROM worktrees ORDER BY created_at, card_id, machine, repo_key")
      .all();
    return rows.map(worktreeRowOf);
  }

  /** Deletes the card's worktree rows on the machine: every row, or only the row of one repo. */
  deleteWorktree(card: string, machine: string, repoKey?: string): void {
    this.#db
      .query(
        `DELETE FROM worktrees WHERE card_id = $card AND machine = $machine
         AND ($repo_key IS NULL OR repo_key = $repo_key)`,
      )
      .run({ card, machine, repo_key: repoKey ?? null });
  }

  /**
   * Records the exits of sessions whose unit a caller confirmed gone, in one transaction:
   * if a write throws, none is kept. A row that is no longer the one seen (gone, replaced,
   * resumed or on another unit) is skipped. `by` names the caller in the event reason.
   * Returns the ids that were recorded.
   */
  recordConfirmedGone(
    seen: readonly SessionRow[],
    by: string,
    reasons?: ReadonlyMap<string, ExitReason>,
  ): string[] {
    return this.atomically(() => {
      const written: string[] = [];
      for (const was of seen) {
        const now = this.#liveSession(was.session_id);
        if (
          now === null ||
          (now.status !== "running" && now.status !== "unreachable") ||
          now.handle !== was.handle ||
          now.started_at !== was.started_at ||
          now.resumed_at !== was.resumed_at
        )
          continue;
        if (this.recordSessionExit(was.session_id, reasons?.get(was.session_id) ?? null, by))
          written.push(was.session_id);
      }
      return written;
    });
  }

  /**
   * The first port of the 100-port range of `card` on `machine`. A range is kept for the card
   * while no other card holds it; a range is held by a card with a session that is not gone,
   * or one given out less than `PORT_HOLD_MS` ago (its session row may not exist yet).
   * The read and the write are one locked transaction, so two starters never get one range.
   */
  portBaseOf(card: string, machine: string, now: number): number {
    const base = this.#portBase(card, machine, now);
    if (base === null) throw new Error("no free port range");
    return base;
  }

  /**
   * The range of a clone gate: the same table and the same held-range rule as a card. The row
   * is held until `releaseGatePorts(key)`, or `GATE_HOLD_MS`. Null when no range is free.
   */
  gatePortBase(key: string, machine: string, now: number): number | null {
    return this.#portBase(`${GATE_KEY_PREFIX}${key}`, machine, now);
  }

  /** Deletes the row of a gate, so its range can go to a session at once. */
  releaseGatePorts(key: string): void {
    this.#db.query("DELETE FROM card_ports WHERE card_id = ?").run(`${GATE_KEY_PREFIX}${key}`);
  }

  #portBase(card: string, machine: string, now: number): number | null {
    return this.atomicallyNow(() => {
      const held = new Set(
        this.#db
          .query<{ port_base: number }, Record<string, string | number>>(
            `SELECT p.port_base FROM card_ports p
             WHERE p.machine = $machine AND p.card_id <> $card
               AND (p.allocated_at > $since
                 OR (p.card_id LIKE 'gate:%' AND p.allocated_at > $gate_since)
                 OR EXISTS (
                 SELECT 1 FROM sessions s WHERE s.card_id = p.card_id
                   AND s.machine = p.machine AND s.status <> 'gone'))`,
          )
          .all({
            $machine: machine,
            $card: card,
            $since: now - PORT_HOLD_MS,
            $gate_since: now - GATE_HOLD_MS,
          })
          .map((r) => r.port_base),
      );
      const mine = this.#db
        .query<{ machine: string; port_base: number }, [string]>(
          "SELECT machine, port_base FROM card_ports WHERE card_id = ?",
        )
        .get(card);
      if (mine !== null && mine.machine === machine && !held.has(mine.port_base))
        return mine.port_base;
      let base = PORT_FIRST;
      while (held.has(base)) base += PORT_RANGE;
      if (card.startsWith(GATE_KEY_PREFIX) && base + PORT_RANGE - 1 > PORT_LAST) return null;
      this.#db
        .query(
          `INSERT INTO card_ports (card_id, machine, port_base, allocated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (card_id) DO UPDATE SET machine = excluded.machine,
             port_base = excluded.port_base, allocated_at = excluded.allocated_at`,
        )
        .run(card, machine, base, now);
      return base;
    });
  }

  /** Runs `fn` in one write transaction: if it throws, nothing it wrote is kept. */
  atomically<T>(fn: () => T): T {
    return this.atomicallyNow(fn);
  }

  /**
   * Like `atomically`, but the write lock is taken at the start. A peer connection that
   * runs the same read-then-write waits for it and then sees what this call wrote.
   */
  atomicallyNow<T>(fn: () => T): T {
    if (this.#db.inTransaction) return this.#db.transaction(fn).immediate();
    return this.#db
      .transaction(() => {
        this.#immediate = true;
        try {
          return fn();
        } finally {
          this.#immediate = false;
        }
      })
      .immediate();
  }

  /**
   * The state of a stored fold over every event so far: its stored state with the events
   * written since applied (`runFold`). The rows it reads count in `events_read` as `fold`.
   */
  fold<S>(def: FoldDef<S>): S {
    return runFold(
      {
        db: this.#db,
        parse: (rows) => this.#eventRows("fold", rows),
        immediate: this.#immediate,
        busyMs: this.#busyMs,
      },
      def,
    );
  }

  /** True when a `pmv.fail-told` event of the card and commit has no later `pmv.fail-cleared`. */
  pmvFailTold(card: string, commit: string): boolean {
    let told = false;
    const floor = this.landingFloor(card);
    for (const e of this.cardEvents(card)) {
      if (e.id <= floor || e.data.commit !== commit) continue;
      if (e.kind === "pmv.fail-told") told = true;
      else if (e.kind === "pmv.fail-cleared") told = false;
    }
    return told;
  }

  /** Records that the failed check of the card at the commit was told. Call inside a write transaction. */
  markPmvFailTold(card: string, commit: string): void {
    this.appendEvent("pmv.fail-told", { card, commit });
  }

  /**
   * Stores a `message` or an `ask`, stamped with the injected clock. Returns its id.
   * A `reply_to` that names no message, or a message that is not between the same two
   * addresses (either direction, `auto:<a>` counting as `<a>`), throws and stores nothing.
   */
  addMessage(m: NewMessage & { readonly kind: MessageKind }): number {
    const { kind, ...rest } = m;
    // A caller outside the type check (a parsed value) can still leave the kind out.
    const given: MessageKind | undefined = kind;
    if (given === undefined) throw new Error(`message from ${m.from} to ${m.to} has no kind`);
    return this.#insertMessage(this.#withSenderCard(rest), MessageKind.parse(kind));
  }

  /**
   * An ask that names no card gets the card of the session that sends it, so a card text that
   * the block decider decides reaches the card. A card the sender names stays as given.
   */
  #withSenderCard(m: NewMessage): NewMessage {
    if (m.type !== "ask" || (m.card_id ?? null) !== null) return m;
    const card = this.#liveSession(m.from)?.card_id ?? null;
    return card === null ? m : { ...m, card_id: card };
  }

  /**
   * Stores a message that devd's own code sends, with the kind that says what happened.
   * `kind` is required, so a send with no kind does not compile.
   */
  addDevdMessage(m: NewMessage & { readonly kind: MessageKind }): number {
    return this.addMessage(m);
  }

  /** Sets the operator split (`operator.enabled`) for this connection. */
  setOperatorOn(on: boolean): void {
    this.operatorOn = on;
  }

  /**
   * Applies the route table to one write, for every recipient. A kind with handler `none` is a
   * record: stored as read, so it is never pending and starts no model turn. An ask, a reply and
   * a message that the owner must clear are never records, so such a write throws. A kind with
   * handler `lead` goes only to a team lead; `ops` or `em` only to the EM or the operator. A
   * `sender-chosen` kind goes where its send site addressed it. Returns true for a record.
   */
  #applyRoute(
    kind: MessageKind,
    m: { type: string; from: string; reply_to: number | null; mustClear: boolean },
    to: string,
  ): boolean {
    const { handler } = KIND_ROUTE[kind];
    switch (handler) {
      case "none":
        if (m.type !== "message" || m.reply_to !== null || m.mustClear)
          throw new Error(
            `kind ${kind} is a record and cannot be sent as ${m.reply_to !== null ? "a reply" : m.mustClear ? "a message the owner must clear" : "an ask"}`,
          );
        return true;
      case "lead":
        if (!this.#isLeadAddress(to))
          throw new Error(`kind ${kind} goes to a team lead, not to ${to}`);
        return this.#endNoticeIsQuiet(kind, m, to);
      case "ops":
      case "em":
        if (!this.#isParentAddress(to, m.type))
          throw new Error(`kind ${kind} goes to the EM or the operator, not to ${to}`);
        return false;
      case "sender-chosen":
        return false;
    }
  }

  /**
   * True for a notice of devd that an Engineer ended, sent to an address the chief of staff holds
   * for the lead: it asks for nothing, as the ask or blocker it names is listed on its own.
   */
  #endNoticeIsQuiet(
    kind: MessageKind,
    m: { type: string; reply_to: number | null; mustClear: boolean },
    to: string,
  ): boolean {
    return (
      kind.startsWith("engineer-ended-") &&
      m.type === "message" &&
      m.reply_to === null &&
      !m.mustClear &&
      this.#standIn.includes(to)
    );
  }

  /** True when `addr` is a team lead: `tl:<project>`, or the id or name of a session at tl. */
  #isLeadAddress(addr: string): boolean {
    const bare = addr.startsWith("auto:") ? addr.slice(5) : addr;
    return bare.startsWith("tl:") || this.getSession(bare)?.role === "tl";
  }

  /**
   * True when `addr` is the EM or the operator, by role address, session id or session name. An
   * ask may also name the owner or the lead address, which the EM's escalation uses: a message to the owner is already readdressed to the EM.
   */
  #isParentAddress(addr: string, type: string): boolean {
    const bare = addr.startsWith("auto:") ? addr.slice(5) : addr;
    if (bare === "em" || bare === OPS_ADDRESS) return true;
    if ((bare === "owner" || bare === "lead") && type === "ask") return true;
    const role = this.getSession(bare)?.role;
    return role === "em" || role === "operator";
  }

  /**
   * Moves what waits when the operator split is switched. `on`: every unread message and open ask
   * stored for em (or the id of the session at em) that the routing rule sends to ops goes to ops.
   * `off`: every unread message and open ask stored for ops goes back to em. Returns the count.
   */
  moveWaitingMessages(direction: "on" | "off"): number {
    return this.atomicallyNow(() => {
      const emIds = this.listSessions()
        .filter((r) => r.role === "em")
        .map((r) => r.session_id);
      const from = direction === "on" ? ["em", ...emIds] : [OPS_ADDRESS];
      const marks = from.map(() => "?").join(", ");
      const rows = z
        .array(
          z.object({
            id: z.number(),
            type: z.string(),
            from_addr: z.string(),
            to_addr: z.string(),
            message_kind: StoredMessageKind,
            message_class: z.string().nullable(),
            reply_to: z.number().nullable(),
          }),
        )
        .parse(
          this.#db
            .query(
              `SELECT id, type, from_addr, to_addr, message_kind, message_class, reply_to FROM messages
                 WHERE (acked_at IS NULL OR type = 'ask') AND to_addr IN (${marks}) ORDER BY id`,
            )
            .all(...from),
        );
      const moved = rows.filter(
        (m) =>
          (m.type !== "ask" || !this.hasReply(m.id)) &&
          (direction === "off" ||
            this.#movesToOps(
              m.from_addr,
              m.to_addr,
              m.message_kind,
              m.message_class,
              m.reply_to,
              m.id,
              this.eventWhere("owner.push-class", { message: m.id }, "oldest")?.data
                .owner_must_clear === true,
            )),
      );
      for (const m of moved)
        this.#db
          .query("UPDATE messages SET to_addr = $to WHERE id = $id")
          .run({ to: direction === "on" ? OPS_ADDRESS : "em", id: m.id });
      return moved.length;
    });
  }

  /** Moves one open ask that waits at em or lead to ops; used by the escalation pass. */
  moveAskToOps(id: number): void {
    this.#db
      .query(
        "UPDATE messages SET to_addr = $to WHERE id = $id AND type = 'ask' AND to_addr IN ('em', 'lead')",
      )
      .run({ to: OPS_ADDRESS, id });
  }

  /** Whether a session row is an operator session, by id or by name. */
  #isOperatorSender(sender: string): boolean {
    if (sender === OPS_ADDRESS) return true;
    return this.getSession(sender)?.role === "operator";
  }

  /**
   * The one routing rule of the operator split, read from the route table: a message to em (or to
   * the id of the session at em) goes to ops unless the table routes it to em. A kind of devd's
   * own code goes by its class. A session kind (and a stored row with no kind) stays only when the
   * owner sent it, when the operator sent it with an owner class, or when it is the first reply
   * to an ask that em sent.
   */
  #movesToOps(
    from: string,
    to: string,
    kind: MessageKind | null,
    messageClass: string | null,
    replyTo: number | null,
    selfId = Number.MAX_SAFE_INTEGER,
    mustClear = false,
  ): boolean {
    if (to !== "em" && this.getSession(to)?.role !== "em") return false;
    // A notice the owner must clear stays at em: em owns the row and runs `devd ack <id> --reason`.
    if (mustClear) return false;
    const session = kind === null || isSessionKind(kind);
    // The tick and poll send their notices through `devd tell`, so they are stored as sent by the
    // owner: only the owner's own line (a session kind) stays at em.
    if (from === "owner" && session) return false;
    // A class that a copy carries (an escalation) decides before the kind does.
    if (!session)
      return (
        handlerOf({ from_addr: from, message_kind: kind, message_class: messageClass }) !== "em"
      );
    if (this.#isOperatorSender(from) && isOwnerClass(messageClass)) return false;
    return !this.firstReplyToEmAsk(replyTo, selfId);
  }

  /** True when `replyTo` is an ask that em sent and no earlier reply answers it. */
  firstReplyToEmAsk(replyTo: number | null, selfId = Number.MAX_SAFE_INTEGER): boolean {
    if (replyTo === null) return false;
    const target = this.getMessage(replyTo);
    if (target === null || target.type !== "ask" || (target.closed_at ?? null) !== null)
      return false;
    if (target.from_addr !== "em" && this.getSession(target.from_addr)?.role !== "em") return false;
    const earlier = this.#db
      .query("SELECT COUNT(*) AS n FROM messages WHERE reply_to = $t AND id < $self")
      .get({ t: replyTo, self: selfId });
    return z.object({ n: z.number() }).parse(earlier).n === 0;
  }

  /**
   * Owner input echoes: the same text from the owner to the same target, type, kind and thread
   * inside the window is one input sent again. Gives the id of the first copy, else null. An
   * input with its own transport id (a Telegram update) is a new input, never a repeat.
   */
  #earlierCopy(
    m: NewMessage,
    type: "message" | "ask",
    to: string,
    kind: MessageKind,
    replyTo: number | null,
  ): number | null {
    if (m.from !== "owner" || type !== "message" || m.external_id !== undefined) return null;
    if (m.keepRepeat === true) return null;
    const row = this.#db
      .query(
        `SELECT id FROM messages
         WHERE from_addr = $from AND to_addr = $to AND text = $text AND type = $type
           AND message_kind IS $messageKind AND reply_to IS $replyTo AND created_at >= $since
         ORDER BY id LIMIT 1`,
      )
      .get({
        from: m.from,
        to,
        text: m.text,
        type,
        messageKind: kind,
        replyTo,
        since: this.#clock.now() - REPEAT_MESSAGE_WINDOW_MS,
      });
    return row === null ? null : z.object({ id: z.number() }).parse(row).id;
  }

  #earlierAnswer(m: NewMessage, type: "message" | "ask", to: string, replyTo: number | null) {
    return type === "ask" && replyTo === null && m.keepRepeat !== true
      ? this.#latestAnswerTo(m.from, to, m.text)
      : null;
  }

  /** The ask columns of a new row; throws, before any write, on an unknown `ask_kind`. */
  #askColumns(m: NewMessage, type: "message" | "ask") {
    const spec = m.ask_kind === undefined ? null : askKindSpec(m.ask_kind);
    if (m.ask_kind !== undefined && (type !== "ask" || spec === null))
      throw new Error(`ask_kind ${m.ask_kind} is not a kind of ask`);
    const def = type === "ask" && m.to === "owner" ? m.owner_default : undefined;
    return {
      askKind: m.ask_kind ?? null,
      askOwner: spec?.owner ?? null,
      defaultText: def?.text ?? null,
      deadlineAt: def === undefined ? null : this.#clock.now() + def.timeout_ms,
      key: type === "ask" ? (m.idempotency_key ?? null) : null,
    };
  }

  /** The id of the ask this sender already stored under the same idempotency key, or null. */
  #firstAsk(m: NewMessage, type: "message" | "ask"): number | null {
    if (type !== "ask" || m.idempotency_key === undefined) return null;
    const row = this.#db
      .query("SELECT id FROM messages WHERE from_addr = $from AND idempotency_key = $key")
      .get({ from: m.from, key: m.idempotency_key });
    return row === null ? null : z.object({ id: z.number() }).parse(row).id;
  }

  #insertMessage(m: NewMessage, kind: MessageKind): number {
    const type: "message" | "ask" = MessageType.parse(m.type);
    let to = m.to;
    let routedFrom = false;
    // The class check itself lives in `pushToOwner`, the CLI path.
    if (type === "ask" && m.to === "owner" && isAskClass(ROUTINE_ASK_CLASSES, m.class)) {
      to = "em";
      routedFrom = true;
    }
    // A notice from devd's own code (a kind that is not a session kind) never reaches the owner's
    // window: it is stored at em, and the operator rule below moves it on when its class is not
    // em's. A session send to the owner (the EM's tell) stays at the owner.
    const readdressed = type === "message" && !isSessionKind(kind) && m.to === "owner";
    if (readdressed) to = "em";
    // The operator split: machine traffic for em goes to ops. The reply check below accepts
    // either address, so a lead can answer a thread that moved.
    const asAddressed = to;
    const replyTo = m.reply_to ?? null;
    const messageClass = m.message_class ?? null;
    if (
      this.operatorOn &&
      this.#movesToOps(
        m.from,
        to,
        kind,
        messageClass,
        replyTo,
        undefined,
        m.owner_must_clear === true,
      )
    )
      to = OPS_ADDRESS;
    if (replyTo !== null) {
      const target = this.getMessage(replyTo);
      // The chief of staff holds the stand-in addresses and sends as its session: both are `em`.
      const bare = (a: string) => {
        const plain = a.startsWith("auto:") ? a.slice(5) : a;
        return this.#standIn.includes(plain) || this.getSession(plain)?.role === "em"
          ? "em"
          : plain;
      };
      const pair = (a: string, b: string) => [bare(a), bare(b)].sort().join("\n");
      if (
        target === null ||
        (pair(target.from_addr, target.to_addr) !== pair(m.from, m.to) &&
          pair(target.from_addr, target.to_addr) !== pair(m.from, to) &&
          pair(target.from_addr, target.to_addr) !== pair(m.from, asAddressed))
      )
        throw new Error(`reply_to ${replyTo} names no message of this conversation`);
    }
    // The write lock comes first: a deferred read-then-write fails at once with SQLITE_BUSY
    // when a peer commits between the read of the earlier answer and the insert.
    // An ask, a reply and a message to the owner are never quiet.
    const quiet = this.#applyRoute(
      kind,
      { type, from: m.from, reply_to: replyTo, mustClear: m.owner_must_clear === true },
      to,
    );
    const storedRead = m.acked === true || quiet;
    const quietMark = quiet ? 1 : null;
    const askColumns = this.#askColumns(m, type);
    return this.atomicallyNow(() => {
      const first = this.#firstAsk(m, type);
      if (first !== null) return first;
      const same = this.#earlierCopy(m, type, to, kind, replyTo);
      if (same !== null) return same;
      this.#askEndsWait(type, m.from);
      // A late repeat of an answered ask is stored read and gets the earlier answer, so it
      // wakes nobody and the asker still reads an answer.
      const earlier = this.#earlierAnswer(m, type, to, replyTo);
      const id = this.#withId("messages", (newId) => {
        this.#db
          .query(
            `INSERT INTO messages
             (id, type, from_addr, to_addr, text, reply_to, created_at, acked_at, card_id, escalated_from,
              urgency, message_kind, message_class, quiet,
              ask_kind, owner, default_text, deadline_at, idempotency_key)
           VALUES ($id, $type, $from, $to, $text, $replyTo, $at, $ackedAt, $cardId, $escalatedFrom,
              $urgency, $messageKind, $messageClass, $quiet,
              $askKind, $askOwner, $defaultText, $deadlineAt, $key)`,
          )
          .run({
            id: newId,
            ...askColumns,
            messageClass,
            quiet: quietMark,
            messageKind: kind,
            urgency: m.urgency ?? "high",
            cardId: m.card_id ?? null,
            escalatedFrom: m.escalated_from ?? null,
            type,
            from: m.from,
            to,
            text: m.text,
            replyTo,
            at: this.#clock.now(),
            ackedAt: storedRead || earlier !== null ? this.#clock.now() : null,
          });
        return newId;
      });
      if (earlier !== null) this.#copyEarlierAnswer(earlier, m.from, id);
      else if (type === "ask" && m.ask_kind !== undefined) this.#openAskBlocker(id, m, m.ask_kind);
      this.#noteAdded(id, m, to, routedFrom, readdressed);
      return id;
    });
  }

  /**
   * The blocker of a typed ask, in the transaction of the ask: its first holder is the owner of
   * its kind (`blockerRoute`). It closes when the ask closes (`#writeClose`).
   */
  #openAskBlocker(id: number, m: NewMessage, askKind: string): void {
    const project = this.getSession(m.from)?.project ?? "";
    this.openBlocker({
      card: m.card_id ?? `ask-${id}`,
      project,
      cause: `ask.${id}`,
      detail: m.text.split("\n")[0] ?? m.text,
      remedy_kind: "none",
      remedy: "",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      kind: ASK_BLOCKER,
      holder: blockerRoute({ type: "ask", askKind, project: project === "" ? null : project }),
    });
  }

  /** Stores the earlier answer of a repeated ask as a reply to the new ask `askId`, unread. */
  #copyEarlierAnswer(
    earlier: { type: string; from: string; text: string; messageKind: MessageKind | null },
    asker: string,
    askId: number,
  ): void {
    this.#withId("messages", (id) =>
      this.#db
        .query(
          `INSERT INTO messages
           (id, type, from_addr, to_addr, text, reply_to, created_at, acked_at, message_kind)
         VALUES ($id, $type, $from, $to, $text, $replyTo, $at, NULL, $messageKind)`,
        )
        .run({
          id,
          // A reply is never a record, and an old row with no kind has none to copy.
          messageKind:
            earlier.messageKind === null || KIND_ROUTE[earlier.messageKind].handler === "none"
              ? "session-answer"
              : earlier.messageKind,
          type: earlier.type,
          from: earlier.from,
          to: asker,
          text: earlier.text,
          replyTo: askId,
          at: this.#clock.now(),
        }),
    );
  }

  /** The default and deadline stored for an ask to the owner, or null. */
  ownerAskDefault(
    id: number,
  ): { default_text: string; deadline_at: number; resolved_at: number | null } | null {
    const row = this.getMessage(id);
    if (row?.default_text == null || row.deadline_at == null) return null;
    return {
      default_text: row.default_text,
      deadline_at: row.deadline_at,
      resolved_at: row.applied_at ?? null,
    };
  }

  /** True when a row answers the ask `id` by `reply_to`. */
  hasReplyRow(id: number): boolean {
    return (
      this.#db.query("SELECT 1 FROM messages WHERE reply_to = $id LIMIT 1").get({ id }) !== null
    );
  }

  /** Closes a typed ask as expired. A legacy ask (null kind), a closed ask and an applied ask stay as they are. */
  expireAsk(id: number): boolean {
    return (
      this.#writeClose(
        id,
        this.#clock.now(),
        "expired",
        "AND type = 'ask' AND ask_kind IS NOT NULL AND closed_at IS NULL AND applied_at IS NULL",
      ) > 0
    );
  }

  /**
   * Sends the default of each owner ask that is past its deadline with no answer, once, to
   * the asker, and sets `applied_at`. The send and the write are one transaction. Returns
   * the ids of the asks applied. An ask with an answer is closed as answered, with no send.
   */
  resolveOwnerAsksByDefault(): number[] {
    const now = this.#clock.now();
    return this.atomicallyNow(() => {
      const due = z.array(z.object({ id: z.number(), default_text: z.string() })).parse(
        this.#db
          .query(
            `SELECT id, default_text FROM messages
               WHERE default_text IS NOT NULL AND applied_at IS NULL AND closed_at IS NULL
                 AND deadline_at <= $now ORDER BY id`,
          )
          .all({ now }),
      );
      const done: number[] = [];
      for (const d of due) {
        const ask = this.getMessage(d.id);
        if (ask === null) continue;
        if (this.hasReplyRow(ask.id)) {
          this.#writeClose(ask.id, now, "answered", "");
          continue;
        }
        this.addDevdMessage({
          kind: "owner-ask-default",
          type: "message",
          from: "owner",
          to: ask.from_addr,
          text: `No answer from the owner in time. Default taken: ${d.default_text}`,
          reply_to: ask.id,
        });
        this.#db
          .query("UPDATE messages SET applied_at = $now WHERE id = $id")
          .run({ now, id: ask.id });
        done.push(ask.id);
      }
      return done;
    });
  }

  /**
   * The answer with the highest id to any earlier ask with this exact sender, target and
   * text (a reply to the sender; a session answers under its id, not the ask's target
   * name), or null when none has an answer.
   */
  #latestAnswerTo(
    from: string,
    to: string,
    text: string,
  ): { type: string; from: string; text: string; messageKind: MessageKind | null } | null {
    const row = this.#db
      .query(
        `SELECT r.type, r.from_addr AS "from", r.text, r.message_kind AS "messageKind" FROM messages a
         JOIN messages r ON r.reply_to = a.id AND r.to_addr = a.from_addr
         WHERE a.type = 'ask' AND a.reply_to IS NULL
           AND a.from_addr = $from AND a.to_addr = $to AND a.text = $text
         ORDER BY r.id DESC LIMIT 1`,
      )
      .get({ from, to, text });
    return row === null
      ? null
      : z
          .strictObject({
            type: z.string(),
            from: z.string(),
            text: z.string(),
            messageKind: StoredMessageKind,
          })
          .parse(row);
  }

  /** The events that follow a stored message: its routing and its owner push class. */
  #noteAdded(
    id: number,
    m: { class?: unknown; owner_must_clear?: unknown; push_kind?: unknown },
    to: string,
    routedFrom: boolean,
    readdressed: boolean,
  ): void {
    if (routedFrom) this.appendEvent("ask.routed", { message: id, routed_from: "owner" });
    if (
      (to === "owner" || readdressed) &&
      (m.class !== undefined || m.owner_must_clear !== undefined || m.push_kind !== undefined)
    ) {
      this.appendEvent("owner.push-class", {
        message: id,
        class: jsonScalar(m.class),
        owner_must_clear: jsonScalar(m.owner_must_clear),
        push_kind: jsonScalar(m.push_kind),
      });
    }
  }

  /** Whether `sender` is an EM session (not devd itself). */
  #isEmSession(sender: string): boolean {
    const row =
      this.getSession(sender) ?? this.listSessions().find((s) => s.name === sender) ?? null;
    return row?.role === "em";
  }

  /** Whether the role rule lets `sender` push: an EM session, or devd itself or the owner. */
  #mayPush(sender: string): boolean {
    if (INTERNAL_SENDERS.has(sender)) return true;
    const row =
      this.getSession(sender) ?? this.listSessions().find((s) => s.name === sender) ?? null;
    return row?.role === "em";
  }

  /**
   * Stores a message to the owner when the push rules allow it. Otherwise stores a
   * `refused_pushes` row and returns the reason. Either write is one transaction; a write
   * failure throws and keeps nothing, so the sender can retry.
   */
  pushToOwner(m: {
    type: "message" | "ask";
    from: string;
    text: string;
    class?: unknown;
    owner_must_clear?: unknown;
    push_kind?: unknown;
    reply_to?: number;
    card_id?: string | undefined;
    /** The EM tells a rolling hour allows; unset: no cap. */
    max_per_hour?: number;
    owner_default?: { text: string; timeout_ms: number } | undefined;
    ask_kind?: string | undefined;
    idempotency_key?: string | undefined;
    /** Refuse an ask that has no `owner_default`: set by the `devd ask` command. */
    require_default?: boolean;
    /** The kind of the message: devd's own, or `session-ask`, `session-tell` or `owner-line`. */
    kind: MessageKind;
  }):
    | { ok: true; id: number }
    | { ok: false; reason: PushRefusal | "ask-class" | "no-default" }
    | { ok: false; reason: "rate"; next_at: number } {
    return this.atomicallyNow(() => {
      if (m.type === "ask" && !isAskClass(ASK_CLASSES, m.class))
        return { ok: false, reason: "ask-class" };
      if (m.type === "ask" && isAskClass(ROUTINE_ASK_CLASSES, m.class))
        return { ok: true, id: this.addMessage({ ...m, to: "owner" }) };
      const reason = pushRefusal(
        {
          text: m.text,
          isEm: this.#mayPush(m.from),
          emSession: this.#isEmSession(m.from),
          push_kind: m.push_kind,
          class: m.class,
          ask: m.type === "ask",
        },
        MAX_PUSH_TEXT,
        this.#idKeys,
      );
      if (
        reason === null &&
        m.type === "ask" &&
        m.require_default === true &&
        m.owner_default === undefined
      )
        return { ok: false, reason: "no-default" };
      if (reason === null) {
        const next = this.pushRateWait(m);
        if (next !== null) return { ok: false, reason: "rate", next_at: next };
        return { ok: true, id: this.addMessage({ ...m, to: "owner" }) };
      }
      this.#insertRefused(m.from, m.push_kind, m.class, m.text, reason);
      return { ok: false, reason };
    });
  }

  /**
   * When the next EM tell to the owner may go, or null when it may go now. Counts the stored
   * EM tells to the owner of the last hour, except the BLOCKED ones. A refused tell is not stored.
   */
  pushRateWait(m: {
    type: string;
    from: string;
    text: string;
    max_per_hour?: number;
  }): number | null {
    if (m.max_per_hour === undefined || m.type !== "message") return null;
    if (INTERNAL_SENDERS.has(m.from) || !this.#mayPush(m.from)) return null;
    if (m.text.startsWith("BLOCKED:")) return null;
    const hour = 3_600_000;
    const rows = z
      .array(z.object({ id: z.number(), from_addr: z.string(), created_at: z.number() }))
      .parse(
        this.#db
          .query(
            `SELECT id, from_addr, created_at FROM messages
         WHERE to_addr = 'owner' AND type = 'message' AND created_at > $since
           AND substr(text, 1, 8) <> 'BLOCKED:'
         ORDER BY created_at, id`,
          )
          .all({ since: this.#clock.now() - hour }),
      );
    const exempt = new Set(this.eventsOfKind("owner.rate-exempt").map((e) => e.data.message));
    const counted = rows.filter(
      (r) => !exempt.has(r.id) && !INTERNAL_SENDERS.has(r.from_addr) && this.#mayPush(r.from_addr),
    );
    if (counted.length < m.max_per_hour) return null;
    const oldest = counted[counted.length - m.max_per_hour];
    return oldest === undefined ? null : oldest.created_at + hour;
  }

  #insertRefused(
    sender: string,
    kind: unknown,
    cls: unknown,
    text: string,
    reason: PushRefusal,
  ): void {
    const stored = typeof cls === "string" ? cls : cls === undefined ? null : JSON.stringify(cls);
    this.#db
      .query(
        `INSERT INTO refused_pushes (sender, kind, "class", text, reason, at)
         VALUES ($sender, $kind, $cls, $text, $reason, $at)`,
      )
      .run({
        sender,
        kind: typeof kind === "string" ? kind : null,
        cls: stored,
        text,
        reason,
        at: this.#clock.now(),
      });
  }

  /** The first push rule a stored message about to be pushed breaks, or null. */
  pushRefusalOf(m: MessageRow, maxText?: number): PushRefusal | null {
    const e = this.eventWhere("owner.push-class", { message: m.id }, "oldest");
    return pushRefusal(
      {
        text: m.text,
        isEm: this.#mayPush(m.from_addr),
        emSession: this.#isEmSession(m.from_addr),
        push_kind: e?.data.push_kind,
        class: e?.data.class ?? undefined,
        ask: m.type === "ask",
      },
      maxText,
      this.#idKeys,
    );
  }

  /** Stores a refusal of a message the push code would have sent and acks the message, in one transaction. */
  refuseStoredPush(m: MessageRow, reason: PushRefusal): void {
    this.atomically(() => {
      const e = this.eventWhere("owner.push-class", { message: m.id }, "oldest");
      this.#insertRefused(m.from_addr, e?.data.push_kind, e?.data.class, m.text, reason);
      this.#db
        .query("UPDATE messages SET acked_at = $at WHERE id = $id AND acked_at IS NULL")
        .run({ id: m.id, at: this.#clock.now() });
    });
  }

  /** The refused pushes, oldest first; only those sent by one of `addrs` when it is given. */
  refusedPushes(addrs?: readonly string[]): RefusedPush[] {
    const rows = this.#db
      .query(
        `SELECT id, at, sender, kind, reason, text FROM refused_pushes
         WHERE $a IS NULL OR sender IN (SELECT value FROM json_each($a)) ORDER BY id`,
      )
      .all({ a: addrs === undefined ? null : JSON.stringify(addrs) });
    return z.array(RefusedPush).parse(rows);
  }

  /**
   * Notes in the event log that an Engineer session sent the ask `id`: an `ask.sent` event
   * with the session and the ask id. Events share one order, so the audit can tell
   * which block an ask came before without comparing times. Any other message is ignored.
   */
  noteEngineerAsk(id: number): void {
    const ask = this.getMessage(id);
    if (ask === null || ask.type !== "ask") return;
    const row = this.#liveSession(ask.from_addr);
    if (row === null || row.role !== "engineer" || row.card_id === null) return;
    // No `card` key: the event is a pointer for the audit, not part of the card's history.
    this.appendEvent("ask.sent", { session: row.session_id, ask: id });
  }

  /** True when the card has a `card.em-notified` event, whatever connection it names. */
  emNotified(card: string): boolean {
    return this.cardEvents(card).some((e) => e.kind === "card.em-notified");
  }

  /**
   * Tells the EM once that `card` is done: stores the tell, then the `card.em-notified`
   * event the tick finish step reads. The event names the connection of the card's
   * `card.landed` event, else the only connection that holds the card, else none. A card
   * that has the event gets nothing. Call inside a write transaction so the tell and the
   * event are kept or lost together. Returns whether it stored a notice.
   */
  sendEmNotice(card: string): boolean {
    if (this.emNotified(card)) return false;
    const landed = this.cardEvents(card).find((e) => e.kind === "card.landed");
    let connection = typeof landed?.data.connection === "string" ? landed.data.connection : null;
    if (connection === null) {
      const held = this.trackerCardRowsById(card).filter((r) => r.linear_id === card);
      connection = held.length === 1 ? (held[0]?.connection ?? null) : null;
    }
    const parsed = CardId.safeParse(card);
    const commit = parsed.success ? this.landingCommit(parsed.data) : null;
    const text =
      commit === null
        ? `devd done: ${card} is done.`
        : `devd done: ${card} landed at ${commit.slice(0, 12)} and is done.`;
    this.addDevdMessage({
      kind: "card-done-notice",
      type: "message",
      from: "owner",
      to: "em",
      text,
    });
    this.appendEvent("card.em-notified", { card, connection, commit });
    return true;
  }

  /** Stores a message and an event in one transaction: if either throws, neither is kept. */
  addMessageWithEvent(
    m: Parameters<Store["addDevdMessage"]>[0],
    event: { kind: string; data: Record<string, z.core.util.JSONType> },
  ): number {
    return this.atomically(() => {
      const id = this.addDevdMessage(m);
      // Test hook: pauses here, inside the transaction, with the first row written.
      const pause = process.env.DEVD_TEST_WRITE_PAUSE;
      if (pause !== undefined && pause !== "") holdWriteLock(pause);
      this.appendEvent(event.kind, event.data);
      return id;
    });
  }

  getMessage(id: number): MessageRow | null {
    const row = this.#db.query(`SELECT * FROM messages WHERE id = $id`).get({ id });
    return row === null ? null : parseMessageRow(row);
  }

  /**
   * True when `id` is an ask and its recipient (or `auto:<recipient>`) has sent a message of
   * either type to its sender with a greater id, whatever that message's `reply_to`.
   */
  hasReply(id: number): boolean {
    const row = this.#db
      .query(
        `SELECT 1 AS found FROM messages a WHERE a.id = $id AND a.type = 'ask'
           AND EXISTS (
             SELECT 1 FROM messages r
             WHERE r.id > a.id AND r.to_addr = a.from_addr
               AND (r.from_addr = a.to_addr OR r.from_addr = 'auto:' || a.to_addr))`,
      )
      .get({ id });
    return row !== null;
  }

  /** The open asks to `addr` created at or before `atOrBefore`, oldest first; open by the rule of `#askReasons`. */
  unansweredAsksTo(addr: string, atOrBefore: number): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT a.* FROM messages a
         WHERE a.to_addr = $addr AND a.type = 'ask' AND a.created_at <= $atOrBefore
           AND a.closed_at IS NULL
         ORDER BY a.id`,
      )
      .all({ addr, atOrBefore });
    const asks = rows.map(parseMessageRow);
    const reasons = this.#askReasons(asks.map((a) => a.id));
    return asks.filter((a) => reasons.get(a.id) === null);
  }

  /**
   * Adds a `poll` digest to `to` and acks every unread `poll` message to `to` whose text starts
   * with `prefix`, in one transaction: a failed insert leaves the old digests unread. A digest
   * that is already acked keeps its first `acked_at`.
   */
  supersedeDigest(to: string, prefix: string, text: string, kind: MessageKind): number {
    return this.atomicallyNow(() => {
      this.#db
        .query(
          `UPDATE messages SET acked_at = $at
           WHERE from_addr = 'poll' AND to_addr = $to AND acked_at IS NULL
             AND substr(text, 1, $len) = $prefix`,
        )
        .run({ at: this.#clock.now(), to, prefix, len: prefix.length });
      return this.addDevdMessage({ kind, type: "message", from: "poll", to, text });
    });
  }

  /** Store due EM reminders and their cadence atomically, including across poll processes. */
  remindUnansweredEm(afterMinutes: number): number[] {
    const ancestorAnswered = (
      id: number,
      parents: Map<number, number>,
      replied: { get(params: { id: number }): unknown },
    ): boolean => {
      const visited = new Set<number>();
      let current: number | undefined = id;
      while (current !== undefined && !visited.has(current)) {
        visited.add(current);
        if (replied.get({ id: current }) !== null) return true;
        current = parents.get(current);
      }
      return false;
    };
    const isAnswered = (
      id: number,
      parents: Map<number, number>,
      replied: { get(params: { id: number }): unknown },
    ): boolean => {
      if (ancestorAnswered(id, parents, replied)) return true;
      const descendants = [id];
      const seen = new Set<number>();
      while (descendants.length > 0) {
        const parent = descendants.pop();
        if (parent === undefined || seen.has(parent)) continue;
        seen.add(parent);
        if (replied.get({ id: parent }) !== null) return true;
        descendants.push(
          ...[...parents].filter(([, ancestor]) => ancestor === parent).map(([child]) => child),
        );
      }
      return false;
    };
    return this.atomicallyNow(() => {
      const ids: number[] = [];
      const now = this.#clock.now();
      const parents = this.fold(escalationsFold).parentOf;
      const replied = this.#db.query(
        `SELECT 1 FROM messages a JOIN messages r ON r.reply_to = a.id
         WHERE a.id = $id AND r.type = 'message' AND r.to_addr = a.from_addr LIMIT 1`,
      );
      const alert = this.#db.query(
        `SELECT 1 FROM unanswered_ask_alerts WHERE ask_id = $id AND sent_at > $cutoff`,
      );
      // A closed ask is not due: closing is final, so it never needs an answer again.
      const candidates = this.asksTo("em").filter(
        (ask) => ask.from_addr !== "poll" && (ask.closed_at ?? null) === null,
      );
      // The same fresh test as `openAsksFrom`: an answer written after the last `closeAsks` counts.
      const reasons = this.#askReasons(candidates.map((ask) => ask.id));
      const asks = candidates.filter((ask) => reasons.get(ask.id) === null);
      const due = asks.filter((ask) => {
        if (ask.created_at > now - afterMinutes * 60_000) return false;
        if (alert.get({ id: ask.id, cutoff: now - 30 * 60_000 }) !== null) return false;
        return !isAnswered(ask.id, parents, replied);
      });
      if (due.length === 0) return ids;
      const recent = due
        .slice(-5)
        .reverse()
        .map((ask) => ask.id)
        .join(", ");
      const id = this.supersedeDigest(
        "em",
        "unanswered:",
        `unanswered: ${due.length} requests need an answer. Recent request IDs: ${recent}. Full originals (filter IDs before display): devd messages em --json`,
        "unanswered-digest",
      );
      for (const ask of due) {
        this.#db
          .query(`INSERT INTO unanswered_ask_alerts (ask_id, sent_at) VALUES ($id, $now)
          ON CONFLICT (ask_id) DO UPDATE SET sent_at = excluded.sent_at`)
          .run({ id: ask.id, now });
      }
      ids.push(id);
      return ids;
    });
  }

  /**
   * The card ids named by an open ask to the owner or the EM. An ask is open until it is
   * answered, settled, or its sender is gone (`#askReasons`).
   */
  cardsWithOpenAsk(): Set<string> {
    countStoreQuery("cardsWithOpenAsk");
    const rows = this.#db.query(CARDS_WITH_OPEN_ASK_SQL).all();
    const asks = z.array(z.object({ id: z.number(), card_id: z.string() })).parse(rows);
    const reasons = this.#askReasons(asks.map((a) => a.id));
    return new Set(asks.filter((a) => reasons.get(a.id) === null).map((a) => a.card_id));
  }

  /** The open asks from any of `addrs`, ordered by id. Escalation copies are not asks of their sender. */
  openAsksFrom(addrs: readonly string[]): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT a.* FROM messages a
         WHERE a.type = 'ask' AND a.closed_at IS NULL AND a.escalated_from IS NULL
           AND a.from_addr IN (SELECT value FROM json_each($a))
         ORDER BY a.id`,
      )
      .all({ a: JSON.stringify(addrs) });
    const asks = rows.map((row) => parseMessageRow(row));
    const reasons = this.#askReasons(asks.map((a) => a.id));
    return asks.filter((a) => reasons.get(a.id) === null);
  }

  /** The same asks as `openAsksFrom`. */
  unansweredAsksFrom(addrs: readonly string[]): MessageRow[] {
    return this.openAsksFrom(addrs);
  }

  /**
   * Closes every open ask that is answered, settled, or whose sender is gone, with the first
   * of those reasons that holds. A closed ask never reopens and its reason never changes.
   * Returns how many asks it closed.
   */
  closeAsks(): number {
    return this.atomically(() => {
      const ids = z
        .array(z.strictObject({ id: z.number() }))
        .parse(
          this.#db
            .query("SELECT id FROM messages WHERE type = 'ask' AND closed_at IS NULL ORDER BY id")
            .all(),
        )
        .map((r) => r.id);
      return this.#closeWithReasons(ids);
    });
  }

  /** Records that an ask needs no more escalation, and closes it with the first reason that holds. */
  settleAsk(id: number): void {
    this.atomically(() => {
      this.appendEvent("ask.settled", { message: id });
      const open = this.#db
        .query(
          "SELECT 1 AS found FROM messages WHERE id = $id AND type = 'ask' AND closed_at IS NULL",
        )
        .get({ id });
      if (open !== null) this.#closeWithReasons([id]);
    });
  }

  /**
   * Closes requests to the owner (an ask, or a message) with the EM's reason, in one
   * transaction. An id that is not a message to the owner refuses the whole call. An ask is
   * also settled; every request gets an `owner.request-closed` event, which the reminder reads.
   */
  closeOwnerRequests(ids: readonly number[], reason: string): Result<void, MessageRefusal> {
    return this.atomically(() => {
      for (const id of ids) {
        const m = this.getMessage(id);
        if (m === null) return err({ kind: "unknown", id });
        const flagged =
          this.eventWhere("owner.push-class", { message: id }, "oldest")?.data.owner_must_clear ===
          true;
        if (m.to_addr !== "owner" && !flagged) return err({ kind: "not-yours", id });
      }
      for (const id of ids) {
        this.appendEvent("owner.request-closed", { message: id, reason });
        if (this.getMessage(id)?.type === "ask") this.settleAsk(id);
      }
      return ok(undefined);
    });
  }

  /** The ids among `ids` of asks that are closed. */
  closedAsksAmong(ids: readonly number[]): Set<number> {
    const rows = this.#db
      .query(
        `SELECT id FROM messages
         WHERE id IN (SELECT value FROM json_each($ids)) AND closed_at IS NOT NULL`,
      )
      .all({ ids: JSON.stringify(ids) });
    return new Set(
      z
        .array(z.strictObject({ id: z.number() }))
        .parse(rows)
        .map((r) => r.id),
    );
  }

  #closeWithReasons(ids: readonly number[]): number {
    const reasons = this.#askReasons(ids);
    const at = this.#clock.now();
    let closed = 0;
    for (const id of ids) {
      const reason = reasons.get(id) ?? null;
      if (reason === null) continue;
      closed += this.#writeClose(id, at, reason, "AND closed_at IS NULL");
    }
    return closed;
  }

  /**
   * The one write of `messages.close_reason`. A value outside `CLOSE_REASONS` throws before
   * any write, so a free-text reason never reaches the audit reader. `where` adds to `id = $id`.
   */
  #writeClose(id: number, at: number, reason: string | null, where: string): number {
    if (reason !== null && !isCloseReason(reason))
      throw new Error(`close_reason "${reason}" is not one of ${CLOSE_REASONS.join(", ")}`);
    const changes = this.#db
      .query(`UPDATE messages SET closed_at = $at, close_reason = $reason WHERE id = $id ${where}`)
      .run({ at, reason, id }).changes;
    if (changes > 0) this.#closeAskBlocker(id);
    return changes;
  }

  /** Closes the blocker of an ask that closed. */
  #closeAskBlocker(id: number): void {
    for (const b of this.listBlockers())
      if (b.kind === ASK_BLOCKER && b.cause === `ask.${id}`)
        this.closeBlocker(b.id, `ask ${id} is closed`, "em-answer");
  }

  /**
   * Why each ask of `ids` is closed, or null while it is open. The reasons, in order: answered
   * (a message to the sender that replies to the ask, or a later one from the recipient
   * address, `auto:<recipient>`, or a session named as the recipient), settled (an
   * `ask.settled` event names it), sender gone (the sender is an EM or TL session id whose row
   * is gone). An Engineer's ask stays open when its session ends: a blocked Engineer exits
   * right after it asks, and its card waits for the answer. An escalation copy also
   * meets each reason its parents meet, at any depth, and a closed parent meets its own
   * reason. The first reason that holds anywhere on the chain is the answer.
   */
  #askReasons(ids: readonly number[]): Map<number, CloseReason | null> {
    const out = new Map<number, CloseReason | null>();
    if (ids.length === 0) return out;
    const rows = this.#db
      .query(
        `WITH RECURSIVE chain(ask, member) AS (
           SELECT value, value FROM json_each($ids)
           UNION
           SELECT c.ask, m.escalated_from FROM chain c JOIN messages m ON m.id = c.member
           WHERE m.escalated_from IS NOT NULL
         )
         SELECT c.ask AS id,
           MAX(a.close_reason = 'answered'
               OR EXISTS (SELECT 1 FROM messages r
                          WHERE r.reply_to = a.id AND r.to_addr = a.from_addr
                            AND r.type IN ('message', 'ask'))
               OR EXISTS (SELECT 1 FROM messages r
                          WHERE r.to_addr = a.from_addr AND r.id > a.id
                            AND r.type IN ('message', 'ask')
                            AND r.from_addr IN (a.to_addr, 'auto:' || a.to_addr))
               OR EXISTS (SELECT 1 FROM messages r
                          WHERE r.to_addr = a.from_addr AND r.id > a.id
                            AND r.type IN ('message', 'ask')
                            AND r.from_addr IN (SELECT s.session_id FROM sessions s
                                                WHERE s.name = a.to_addr)))
             AS answered,
           MAX(a.close_reason = 'settled'
               OR a.id IN (SELECT json_extract(e.data, '$.message') FROM events e
                           WHERE e.kind = 'ask.settled' AND json_valid(e.data)))
             AS settled,
           MAX(a.close_reason = 'sender-gone'
               OR EXISTS (SELECT 1 FROM sessions s
                          WHERE s.session_id = a.from_addr AND s.status = 'gone'
                            AND s.role IN ('em', 'tl')))
             AS gone
         FROM chain c JOIN messages a ON a.id = c.member AND a.type = 'ask'
         GROUP BY c.ask`,
      )
      .all({ ids: JSON.stringify(ids) });
    for (const r of rows) {
      const f = z
        .strictObject({
          id: z.number(),
          answered: z.number().nullable(),
          settled: z.number().nullable(),
          gone: z.number().nullable(),
        })
        .parse(r);
      out.set(
        f.id,
        f.answered === 1
          ? "answered"
          : f.settled === 1
            ? "settled"
            : f.gone === 1
              ? "sender-gone"
              : null,
      );
    }
    for (const id of ids) if (!out.has(id)) out.set(id, null);
    return out;
  }

  /**
   * True when `id` is an ask and `auto:<recipient>` has sent a message to its sender with a
   * greater id, whatever that message's type or `reply_to`.
   */
  hasAutoReply(id: number): boolean {
    const row = this.#db
      .query(
        `SELECT 1 AS found FROM messages a WHERE a.id = $id AND a.type = 'ask'
           AND EXISTS (
             SELECT 1 FROM messages r
             WHERE r.id > a.id AND r.to_addr = a.from_addr
               AND r.from_addr = 'auto:' || a.to_addr)`,
      )
      .get({ id });
    return row !== null;
  }

  /** The answer to the message `id`, or null when it has none. */
  answerTo(id: number): MessageRow | null {
    const row = this.#db
      .query(`SELECT * FROM messages WHERE reply_to = $id ORDER BY id LIMIT 1`)
      .get({ id });
    return row === null ? null : parseMessageRow(row);
  }

  /**
   * The asks of sessions to a `tl:<project>` address made at or after `since`, oldest first. It reads
   * only the stored kind `session-ask`, never the text.
   */
  sessionAsksToLeads(since: number): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT * FROM messages
         WHERE type = 'ask' AND message_kind = 'session-ask' AND reply_to IS NULL
           AND to_addr LIKE 'tl:%' AND created_at >= $since
         ORDER BY id`,
      )
      .all({ since });
    return rows.map((r) => parseMessageRow(r));
  }

  /**
   * The `card-proposal` asks of sessions to a `tl:<project>` address made at or after `since`,
   * oldest first. An answer in words does not take an ask out of this list.
   */
  proposalAsksToLeads(since: number): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT * FROM messages
         WHERE type = 'ask' AND message_kind = 'card-proposal' AND reply_to IS NULL
           AND to_addr LIKE 'tl:%' AND created_at >= $since
         ORDER BY id`,
      )
      .all({ since });
    return rows.map((r) => parseMessageRow(r));
  }

  /** The asks that name `card` and have an id below `beforeId`, oldest first. */
  cardAsksBefore(card: string, beforeId: number): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT * FROM messages WHERE type = 'ask' AND card_id = $card AND id < $beforeId ORDER BY id`,
      )
      .all({ card, beforeId });
    return rows.map((r) => parseMessageRow(r));
  }

  /** Every reply to the message `id`, oldest first. */
  answersTo(id: number): MessageRow[] {
    const rows = this.#db
      .query(`SELECT * FROM messages WHERE reply_to = $id ORDER BY id`)
      .all({ id });
    return rows.map((r) => parseMessageRow(r));
  }

  /** Replies to the selected asks, including direct session-to-session answers. */
  answersToMany(ids: readonly number[]): MessageRow[] {
    if (ids.length === 0) return [];
    return this.#db
      .query(
        "SELECT * FROM messages WHERE reply_to IN (SELECT value FROM json_each($ids)) ORDER BY id",
      )
      .all({ ids: JSON.stringify(ids) })
      .map((row) => parseMessageRow(row));
  }

  /**
   * Stores a reply to an ask, addressed to the asker, and acks the ask. An ask may get any number of replies.
   * An unknown id and an id that is not an ask are refused and change nothing. With `link`,
   * the answer records the owner prompt it relays; a prompt that is not a row of that session
   * is refused.
   */
  answerMessage(
    id: number,
    from: string,
    text: string,
    link: { readonly prompt_id: number; readonly session_id: string } | null = null,
  ): Result<number, MessageRefusal> {
    return this.#db
      .transaction((): Result<number, MessageRefusal> => {
        if (link !== null && !this.#hasOwnerPrompt(link.prompt_id, link.session_id))
          return err({ kind: "bad-owner-prompt", prompt_id: link.prompt_id });
        const newId = this.#claimId("messages");
        const res = this.#db
          .query(
            `INSERT INTO messages (id, type, from_addr, to_addr, text, reply_to, created_at,
               owner_prompt_id, message_kind)
             SELECT $newId, 'message', $from, a.from_addr, $text, a.id, $at, $link, 'session-answer'
             FROM messages a
             WHERE a.id = $id AND a.type = 'ask'`,
          )
          .run({ newId, from, text, id, at: this.#clock.now(), link: link?.prompt_id ?? null });
        if (res.changes === 0) {
          const ask = this.getMessage(id);
          if (ask === null) return err({ kind: "unknown", id });
          return err({ kind: "not-an-ask", id });
        }
        const reply = newId;
        this.#db
          .query("UPDATE messages SET acked_at = $at WHERE id = $id AND acked_at IS NULL")
          .run({ id, at: this.#clock.now() });
        return ok(reply);
      })
      .immediate();
  }

  /**
   * Stores a reply from `owner` typed in the EM session, in one transaction. `not-an-owner-ask`:
   * the id is not an ask to `owner`. `answered`: `owner` already replied to this ask.
   * Otherwise returns the reply id.
   */
  answerAsOwner(id: number, text: string): "not-an-owner-ask" | "answered" | number {
    return this.#db
      .transaction((): "not-an-owner-ask" | "answered" | number => {
        const ask = this.getMessage(id);
        if (ask === null || ask.type !== "ask" || ask.to_addr !== "owner")
          return "not-an-owner-ask";
        const done = this.#db
          .query("SELECT 1 AS found FROM messages WHERE reply_to = $id AND from_addr = 'owner'")
          .get({ id });
        if (done !== null) return "answered";
        const res = this.answerMessage(id, "owner", text);
        return res.ok ? res.value : "not-an-owner-ask";
      })
      .immediate();
  }

  /**
   * Stores the owner's reply to an ask, with its `owner.reply` event, in one
   * transaction. `repeat`: this update already answered this ask. `not-an-owner-ask`: the
   * id is not an ask to `owner`. `closed`: the owner already wrote to the ask's sender
   * after the ask. Otherwise returns the reply id.
   */
  answerOwnerAsk(
    id: number,
    text: string,
    updateId: number,
  ): "repeat" | "not-an-owner-ask" | "closed" | number {
    const body = (): "repeat" | "not-an-owner-ask" | "closed" | number => {
      const done = this.eventsOfKind("owner.reply").some(
        (e) => e.data.update === updateId && e.data.ask === id,
      );
      if (done) return "repeat";
      const ask = this.getMessage(id);
      if (ask === null || ask.type !== "ask" || ask.to_addr !== "owner") return "not-an-owner-ask";
      const later = this.#db
        .query(
          `SELECT 1 AS found FROM messages
           WHERE id > $id AND to_addr = $sender AND from_addr IN ('owner', 'auto:owner')`,
        )
        .get({ id, sender: ask.from_addr });
      if (later !== null) return "closed";
      const res = this.answerMessage(id, "owner", text);
      if (!res.ok) return "not-an-owner-ask";
      this.appendEvent("owner.reply", { update: updateId, ask: id });
      return res.value;
    };
    const holdDir = process.env.DEVD_TEST_ANSWER_HOLD;
    if (holdDir === undefined || holdDir === "") return this.#db.transaction(body).immediate();
    return this.#answerHeld(holdDir, body);
  }

  /**
   * Test hook for `answerOwnerAsk`, read only when `DEVD_TEST_ANSWER_HOLD` names a directory.
   * The first caller holds the write lock until a `release` file appears there. A later
   * caller retries `BEGIN IMMEDIATE` without a busy timeout and creates `tried` at its first
   * busy error.
   */
  #answerHeld<T>(dir: string, body: () => T): T {
    const holder = !existsSync(join(dir, "held"));
    if (holder) this.#db.run("BEGIN IMMEDIATE");
    else this.#beginWithoutWaiting(dir);
    try {
      if (holder) holdWriteLock(dir);
      const out = body();
      this.#db.run("COMMIT");
      return out;
    } catch (e) {
      if (this.#db.inTransaction) this.#db.run("ROLLBACK");
      throw e;
    }
  }

  /** Retries `BEGIN IMMEDIATE` every 10 ms, with no busy timeout, for `DEVD_TEST_BUSY_MS`. */
  #beginWithoutWaiting(dir: string): void {
    const limit = Date.now() + Number(process.env.DEVD_TEST_BUSY_MS ?? 5000);
    this.#db.run("PRAGMA busy_timeout = 0");
    for (let tried = false; ; ) {
      try {
        this.#db.run("BEGIN IMMEDIATE");
        return;
      } catch (e) {
        if (!isBusy(e)) throw e;
        if (!tried) writeFileSync(join(dir, "tried"), "");
        tried = true;
        if (Date.now() >= limit) throw e;
        Bun.sleepSync(10);
      }
    }
  }

  /**
   * Acks the messages, all or none: an unknown id, or one whose `to_addr` is not in `owned`,
   * refuses the whole call. An already acked message keeps its first `acked_at`. While the EM
   * reads the owner address, `owner` counts as one of the EM's addresses.
   */
  ackMessages(ids: readonly number[], addrs: readonly string[]): Result<void, MessageRefusal> {
    const owned = this.#withOwner(addrs);
    return this.#db
      .transaction((): Result<void, MessageRefusal> => {
        for (const id of ids) {
          const m = this.getMessage(id);
          if (m === null) return err({ kind: "unknown", id });
          if (!owned.includes(m.to_addr)) return err({ kind: "not-yours", id });
        }
        for (const id of ids)
          this.#db
            .query("UPDATE messages SET acked_at = $at WHERE id = $id AND acked_at IS NULL")
            .run({ id, at: this.#clock.now() });
        return ok(undefined);
      })
      .immediate();
  }

  /**
   * Acks every pending message to `addrs` (`[name, session_id]` of one session) except the
   * ids in `keep`, and writes one `inbox.cleared` event, in one transaction. A `keep` id
   * that is not pending for `addrs` refuses the whole call and changes nothing. No row is
   * deleted. Messages that `pendingMessages` hides stay as they are, and so do rows to `owner`:
   * only the EM's own ack marks one read.
   */
  clearInbox(
    addrs: readonly string[],
    keep: readonly number[],
  ): Result<ClearedInbox, ClearInboxRefusal> {
    return this.#db
      .transaction((): Result<ClearedInbox, ClearInboxRefusal> => {
        const pending = this.pendingMessages(addrs);
        const pendingIds = new Set(pending.map((m) => m.id));
        for (const id of keep) if (!pendingIds.has(id)) return err({ kind: "not-pending", id });
        const kept = [...new Set(keep)];
        const cleared = pending.filter((m) => !kept.includes(m.id) && m.to_addr !== "owner");
        for (const m of cleared)
          this.#db
            .query("UPDATE messages SET acked_at = $at WHERE id = $id AND acked_at IS NULL")
            .run({ id: m.id, at: this.#clock.now() });
        const result: ClearedInbox = {
          count: cleared.length,
          oldest_at: cleared[0]?.created_at ?? null,
          ids: cleared.map((m) => m.id),
          kept,
        };
        this.appendEvent("inbox.cleared", {
          session: addrs[1] ?? addrs[0] ?? null,
          address: addrs[0] ?? null,
          ...result,
        });
        return ok(result);
      })
      .immediate();
  }

  /**
   * Puts `acked_at` back to NULL for `ids`, which a `clearInbox` call acked, and writes an
   * `inbox.clear-undone` event, in one transaction.
   */
  restoreAcks(ids: readonly number[], addrs: readonly string[]): void {
    this.#db
      .transaction(() => {
        for (const id of ids)
          this.#db.query("UPDATE messages SET acked_at = NULL WHERE id = $id").run({ id });
        this.appendEvent("inbox.clear-undone", {
          session: addrs[1] ?? addrs[0] ?? null,
          address: addrs[0] ?? null,
          count: ids.length,
          ids: [...ids],
        });
      })
      .immediate();
  }

  /**
   * Every address that has a message `pendingMessages` could list for it: one query on the
   * message index, with the same rule for a live message. The recovery sweep uses it to skip
   * a session that has no waiting message.
   */
  addressesWithPending(): Set<string> {
    const rows = z.array(z.strictObject({ addr: z.string() })).parse(
      this.#db
        .query(
          `SELECT DISTINCT m.to_addr AS addr FROM messages m
           WHERE m.acked_at IS NULL AND ${LIVE_MESSAGE_SQL}`,
        )
        .all({ cutoff: this.#clock.now() - TELL_TTL_MS }),
    );
    return new Set(rows.map((r) => r.addr));
  }

  /**
   * Live messages to any of `addrs` without `acked_at`, oldest first. A top-level
   * `message` older than `TELL_TTL_MS` is expired, and so is a top-level `poll` message that a newer one
   * with the same text to the same address replaced. `messagesOf` still lists them.
   * While the EM reads the owner address (`emReadsOwnerAfter`), the EM's list also has each
   * unacked row to `owner` above that id, except an ask with a reply. Such a row never expires.
   * With `openRecentOwner`, a row to `owner` also needs no `closed_at`, no reply and a
   * creation time within `OWNER_POINTER_WINDOW_MS`; the pointer pass reads it that way.
   */
  pendingMessages(
    addrs: readonly string[],
    opts: { openRecentOwner?: boolean } = {},
  ): MessageRow[] {
    const after = addrs.includes("em") ? this.emReadsOwnerAfter() : null;
    addrs = this.#withStandIn(addrs);
    const rows = this.#db
      .query(
        `SELECT m.* FROM messages m
         WHERE m.acked_at IS NULL AND m.to_addr IN (SELECT value FROM json_each($a))
           AND ${LIVE_MESSAGE_SQL} AND ${OWNER_OPEN_RECENT_SQL}
         UNION ALL
         SELECT m.* FROM messages m
         WHERE $after IS NOT NULL AND m.acked_at IS NULL AND m.to_addr = 'owner' AND m.id > $after
           AND m.from_addr NOT IN (SELECT value FROM json_each($a))
           AND NOT (m.type = 'ask' AND EXISTS (
             SELECT 1 FROM messages r
             WHERE r.id > m.id AND r.to_addr = m.from_addr
               AND (r.from_addr = m.to_addr OR r.from_addr = 'auto:' || m.to_addr)))
           AND ${OWNER_OPEN_RECENT_SQL}
         ORDER BY id`,
      )
      .all({
        a: JSON.stringify(addrs),
        cutoff: this.#clock.now() - TELL_TTL_MS,
        after,
        strict: opts.openRecentOwner === true ? 1 : 0,
        recent: this.#clock.now() - OWNER_POINTER_WINDOW_MS,
      });
    return rows.map(parseMessageRow);
  }

  /**
   * The records stored for any of `addrs`, newest first: the rows the route table stored as read
   * (`quiet` 1). `pendingMessages` never lists them. With `sinceMs`, only rows created at or after it.
   */
  recordMessages(addrs: readonly string[], sinceMs: number | null = null): MessageRow[] {
    return this.#db
      .query(
        `SELECT * FROM messages
         WHERE quiet = 1 AND to_addr IN (SELECT value FROM json_each($a))
           AND ($since IS NULL OR created_at >= $since)
         ORDER BY id DESC`,
      )
      .all({ a: JSON.stringify(addrs), since: sinceMs })
      .map(parseMessageRow);
  }

  /**
   * The id after which the EM reads the rows to `owner`: the message of the first
   * `owner.push-start` event with `via: "em"`, which the poll writes once when no owner
   * transport exists. Null when there is none.
   */
  emReadsOwnerAfter(): number | null {
    const row = this.#db
      .query(
        `SELECT json_extract(data, '$.message') AS message FROM events
         WHERE kind = 'owner.push-start' AND json_valid(data)
           AND json_extract(data, '$.via') = 'em'
         ORDER BY id LIMIT 1`,
      )
      .get();
    return row === null ? null : z.strictObject({ message: z.number() }).parse(row).message;
  }

  /** `addrs` with `owner` added when they are the EM's: the EM acks and points for the owner's rows. */
  #withOwner(addrs: readonly string[]): readonly string[] {
    const own = this.#withStandIn(addrs);
    return addrs.includes("em") && !addrs.includes("owner") ? [...own, "owner"] : own;
  }

  /** True when the chief of staff is the only standing session (`chiefAlone` of the config). */
  isChiefAlone(): boolean {
    return this.#standIn.length > 0;
  }

  /** The addresses `em` reads as its own (`standInAddresses`): a send to one is read, though its session is stopped. */
  standInAddresses(): readonly string[] {
    return this.#standIn;
  }

  /** `addrs` with the stand-in addresses added when they are the EM's. */
  #withStandIn(addrs: readonly string[]): readonly string[] {
    return addrs.includes("em") ? [...new Set([...addrs, ...this.#standIn])] : addrs;
  }

  /**
   * Writes one `tl_wakes` row for the start of a TL or EM model turn. `due` holds the ids of the
   * messages that were due and started it; `pending` is the number the same read found pending.
   * The cause comes from the due messages; with some pending and none due (the owner typed) it is
   * `owner`; with nothing pending it is `none`. `delivery` names that one delivery: a retry of
   * it carries the same name and writes nothing. Another role, and an unknown session, write
   * nothing. True when it wrote a row.
   */
  recordTlWake(
    sessionId: string,
    due: readonly number[],
    delivery: string,
    pending: number = due.length,
  ): boolean {
    return this.#db
      .transaction(() => {
        const session = this.#liveSession(sessionId);
        if (session === null || (session.role !== "tl" && session.role !== "em")) return false;
        const fresh = this.#db
          .query("INSERT OR IGNORE INTO tl_wake_deliveries (delivery) VALUES (?)")
          .run(delivery);
        if (fresh.changes === 0) return false;
        const kinds = due.flatMap((id) => {
          const m = this.getMessage(id);
          return m === null ? [] : [messageKind(m)];
        });
        const cause = kinds.length === 0 && pending > 0 ? "owner" : wakeCause(kinds);
        this.#db
          .query(
            "INSERT INTO tl_wakes (time, session, cause, pending) VALUES ($time, $session, $cause, $pending)",
          )
          .run({ time: this.#clock.now(), session: session.name, cause, pending });
        return true;
      })
      .immediate();
  }

  /** Every wake row, with its row id. */
  listWakes(): Array<{
    id: number;
    time: number;
    session: string;
    cause: string;
    pending: number;
  }> {
    return this.#db
      .query<{ id: number; time: number; session: string; cause: string; pending: number }, []>(
        "SELECT rowid AS id, time, session, cause, pending FROM tl_wakes ORDER BY time, rowid",
      )
      .all();
  }

  /** The count of TL wakes by cause since `sinceMs`, over all TL sessions, by cause name. */
  wakeCounts(sinceMs: number): Array<{ readonly cause: string; readonly count: number }> {
    return this.#db
      .query<{ cause: string; count: number }, { $since: number }>(
        "SELECT cause, COUNT(*) AS count FROM tl_wakes WHERE time >= $since GROUP BY cause ORDER BY count DESC, cause",
      )
      .all({ $since: sinceMs });
  }

  /**
   * The unacked `ask` and `message` rows to `owner` with an id above `afterId`, oldest first.
   * Unlike `pendingMessages` it hides no expired or repeated tell.
   */
  ownerMessagesAfter(afterId: number): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT * FROM messages
         WHERE to_addr = 'owner' AND acked_at IS NULL AND id > $after
         ORDER BY id`,
      )
      .all({ after: afterId });
    return rows.map(parseMessageRow);
  }

  /**
   * True when the newest message from any of `addrs` is newer than the newest message to any of
   * them, including when they sent a message and received none.
   */
  spokeLast(addrs: readonly string[]): boolean {
    const row = this.#db
      .query(
        `SELECT
           (SELECT MAX(id) FROM messages WHERE from_addr IN (SELECT value FROM json_each($a))) AS sent,
           (SELECT MAX(id) FROM messages WHERE to_addr IN (SELECT value FROM json_each($a))) AS got`,
      )
      .get({ a: JSON.stringify(addrs) });
    const r = z
      .strictObject({ sent: z.number().nullable(), got: z.number().nullable() })
      .parse(row);
    return r.sent !== null && (r.got === null || r.sent > r.got);
  }

  /** The greatest message id, or 0 when there is no message. */
  maxMessageId(): number {
    const row = this.#db.query("SELECT COALESCE(MAX(id), 0) AS id FROM messages").get();
    return z.strictObject({ id: z.number() }).parse(row).id;
  }

  /**
   * The messages created in `[since, until)`, counted by kind and by the two addresses.
   * A row with no kind has a null `kind`.
   */
  messageCountsIn(
    since: number,
    until: number,
  ): { tag: string | null; from_addr: string; to_addr: string; n: number; quiet: number }[] {
    return z
      .array(
        z.strictObject({
          tag: z.string().nullable(),
          from_addr: z.string(),
          to_addr: z.string(),
          n: z.number().int(),
          quiet: z.number().int(),
        }),
      )
      .parse(
        this.#db
          .query(
            `SELECT message_kind AS tag, from_addr, to_addr, COUNT(*) AS n,
                    COUNT(quiet) AS quiet FROM messages
              WHERE created_at >= $since AND created_at < $until
              GROUP BY tag, from_addr, to_addr
              ORDER BY tag, from_addr, to_addr`,
          )
          .all({ since, until }),
      );
  }

  /** Every message created at or after `since` (epoch ms), oldest first. */
  messagesSince(since: number): MessageRow[] {
    return this.#db
      .query("SELECT * FROM messages WHERE created_at >= $since ORDER BY id")
      .all({ since })
      .map(parseMessageRow);
  }

  /**
   * The rows created in `[since, until)`, oldest first, with the fields the route check reads:
   * kind, class, recipient, `quiet`, ack time and whether the owner must clear the row.
   */
  routeRowsIn(
    since: number,
    until: number,
  ): {
    id: number;
    kind: string | null;
    class: string | null;
    type: string;
    to_addr: string;
    quiet: boolean;
    acked: boolean;
    must_clear: boolean;
  }[] {
    const rows = z
      .array(
        z.strictObject({
          id: z.number().int(),
          message_kind: z.string().nullable(),
          message_class: z.string().nullable(),
          type: z.string(),
          to_addr: z.string(),
          quiet: z.number().int().nullable(),
          acked_at: z.number().nullable(),
        }),
      )
      .parse(
        this.#db
          .query(
            `SELECT id, message_kind, message_class, type, to_addr, quiet, acked_at FROM messages
              WHERE created_at >= $since AND created_at < $until ORDER BY id`,
          )
          .all({ since, until }),
      );
    const cleared = new Set(
      this.eventsOfKind("owner.push-class")
        .filter((e) => e.data.owner_must_clear === true)
        .map((e) => e.data.message),
    );
    return rows.map((r) => ({
      id: r.id,
      kind: r.message_kind,
      class: r.message_class,
      type: r.type,
      to_addr: r.to_addr,
      quiet: r.quiet === 1,
      acked: r.acked_at !== null,
      must_clear: cleared.has(r.id),
    }));
  }

  /** Messages from or to any of `addrs`, oldest first. */
  messagesOf(addrs: readonly string[]): MessageRow[] {
    return this.messagesWhere(
      "(to_addr IN (SELECT value FROM json_each($a)) OR from_addr IN (SELECT value FROM json_each($a)))",
      addrs,
    );
  }

  /**
   * The open owner requests, oldest first: a message to the owner that is neither acked nor
   * closed, and a message to em of class `owner-decision` that is not closed, whether acked or
   * not (the session at em acks it when it reads it). With `cutoff` only live requests count,
   * created at or after `cutoff`; a to-owner row must also be an ask or start with BLOCKED.
   */
  openOwnerMessages(cutoff?: number): MessageRow[] {
    const live = cutoff === undefined ? "" : `AND ${OWNER_REQUEST_SQL} AND created_at >= $cutoff`;
    const liveEm = cutoff === undefined ? "" : "AND created_at >= $cutoff";
    const rows = this.#db
      .query(
        `SELECT * FROM messages INDEXED BY messages_to
         WHERE to_addr IN ('owner', 'em') AND closed_at IS NULL AND escalated_from IS NULL
           AND ((to_addr = 'owner' AND acked_at IS NULL ${live})
             OR (to_addr = 'em' AND message_class = 'owner-decision' ${liveEm}))
         ORDER BY created_at, id`,
      )
      .all(cutoff === undefined ? {} : { $cutoff: cutoff });
    return rows.map(parseMessageRow);
  }

  /** How many open requests to the owner were created before `cutoff`, by the rule of `openOwnerMessages`. */
  countOlderOwnerRequests(cutoff: number): number {
    const row = this.#db
      .query(
        `SELECT COUNT(*) AS n FROM messages INDEXED BY messages_to
         WHERE to_addr IN ('owner', 'em') AND closed_at IS NULL AND escalated_from IS NULL
           AND created_at < $cutoff
           AND ((to_addr = 'owner' AND acked_at IS NULL AND ${OWNER_REQUEST_SQL})
             OR (to_addr = 'em' AND message_class = 'owner-decision'))`,
      )
      .get({ $cutoff: cutoff });
    return z.strictObject({ n: z.number() }).parse(row).n;
  }

  /**
   * Closes one open owner request, with no reply. Returns the closed row, or why not:
   * `unknown` (no such id), `not-owner` (neither to the owner nor an em `owner-decision`) or
   * `closed` (not open). An em row is open until closed, acked or not.
   */
  closeOwnerMessage(
    id: number,
    reason?: CloseReason,
  ): MessageRow | "unknown" | "not-owner" | "closed" {
    return this.#db
      .transaction((): MessageRow | "unknown" | "not-owner" | "closed" => {
        const m = this.getMessage(id);
        if (m === null) return "unknown";
        const em = m.to_addr === "em" && m.message_class === "owner-decision";
        if (m.to_addr !== "owner" && !em) return "not-owner";
        if (m.closed_at != null || (!em && m.acked_at != null)) return "closed";
        this.#writeClose(id, this.#clock.now(), reason ?? null, "");
        return m;
      })
      .immediate();
  }

  /** The newest message to one address (and from `from`, when given) whose text starts with `prefix`; null when none. */
  newestMessageWithPrefix(to: string, prefix: string, from?: string): MessageRow | null {
    const row = this.#db
      .query(
        `SELECT * FROM messages
         WHERE to_addr = $to AND ($from IS NULL OR from_addr = $from)
           AND substr(text, 1, length($prefix)) = $prefix
         ORDER BY id DESC LIMIT 1`,
      )
      .get({ to, prefix, from: from ?? null });
    return row === null ? null : parseMessageRow(row);
  }

  /** The open asks to `addr` (not closed, not an escalation copy), oldest first. A reply is not tested here. */
  openAsksTo(addr: string): MessageRow[] {
    const rows = this.#db
      .query(
        `SELECT * FROM messages INDEXED BY messages_open_asks
         WHERE type = 'ask' AND closed_at IS NULL AND to_addr = $addr AND escalated_from IS NULL
         ORDER BY id`,
      )
      .all({ addr });
    return rows.map(parseMessageRow);
  }

  /** The messages of these ids, oldest first. */
  messagesByIds(ids: readonly number[]): MessageRow[] {
    const rows = this.#db
      .query(`SELECT * FROM messages WHERE id IN (SELECT value FROM json_each($ids)) ORDER BY id`)
      .all({ ids: JSON.stringify(ids) });
    return rows.map(parseMessageRow);
  }

  /** The ids, among `ids`, that a message from `from` to `to` replies to. */
  repliedIds(from: string, to: string, ids: readonly number[]): Set<number> {
    const rows = this.#db
      .query(
        `SELECT DISTINCT reply_to FROM messages
         WHERE reply_to IN (SELECT value FROM json_each($ids))
           AND from_addr = $from AND to_addr = $to`,
      )
      .all({ ids: JSON.stringify(ids), from, to });
    return new Set(rows.map((r) => z.strictObject({ reply_to: z.number() }).parse(r).reply_to));
  }

  /** True when every criterion of the stored `criteria` that is not a PASS has a waiver in force. */
  #allNonPassWaived(card: string, commit: string, criteria: string): boolean {
    let json: unknown;
    try {
      json = JSON.parse(criteria);
    } catch {
      return false;
    }
    const list = z.array(z.looseObject({ n: z.number(), verdict: z.string() })).safeParse(json);
    if (!list.success) return false;
    const open = list.data.filter((c) => c.verdict !== "PASS");
    if (open.length === 0) return false;
    const waived = this.#waiversInForce(card, commit);
    return open.every((c) => waived.has(c.n));
  }

  /** The criteria of the card's newest landing at `commit` whose waiver no later unwaive ended. */
  #waiversInForce(card: string, commit: string): Set<number> {
    const waived = new Set<number>();
    for (const e of this.landedEventsOfKind(card, "pmv.waived", "pmv.unwaived")) {
      if (e.data.commit !== commit || typeof e.data.criterion !== "number") continue;
      if (e.kind === "pmv.waived") waived.add(e.data.criterion);
      else waived.delete(e.data.criterion);
    }
    return waived;
  }

  /**
   * The id of the newest CANNOT_JUDGE report of `card` at `commit` whose blocker is not
   * stored yet, or null. A waiver made before the notice would end that report
   * unread, so it is refused until the notice is stored. A reopen ends the report and is not refused.
   */
  undeliveredCannotJudge(card: string, commit: string): number | null {
    const stored = this.getPmvVerdict(card, commit);
    if (stored?.verdict !== "CANNOT_JUDGE") return null;
    // A landing whose every non-PASS criterion is waived holds, so no notice is ever sent for it.
    if (this.#allNonPassWaived(card, commit, stored.criteria)) return null;
    const report = this.cardEventsOfKind(card, "pmv.verdict")
      .filter((e) => e.data.commit === commit)
      .at(-1);
    if (report === undefined) return null;
    const reopened = this.cardEventsOfKind(card, "verify.reopened").at(-1)?.id ?? 0;
    if (reopened > report.id) return null;
    // The blocker of the report (open or closed) is the record that the lead was told.
    const told = this.listBlockers({ card, all: true }).some(
      (b) => b.cause === "criteria cannot be judged" && b.opened_at >= report.at,
    );
    return told ? null : report.id;
  }

  /**
   * Records a `pmv.waived` event unless a CANNOT_JUDGE report of the card's landing has no stored
   * notice; the check and the append are one write transaction. Returns the refusal, or null.
   */
  waiveAfterNotice(w: {
    card: string;
    commit: string;
    criterion: number;
    reason: string;
    by: string;
    criterion_hash?: string;
  }): string | null {
    return this.#db
      .transaction((): string | null => {
        const unread = this.undeliveredCannotJudge(w.card, w.commit);
        if (unread !== null)
          return `the CANNOT_JUDGE report ${unread} of ${w.card} has not reached the team lead; run devd tick first, then waive`;
        if (this.#waiversInForce(w.card, w.commit).has(w.criterion))
          return `criterion ${w.criterion} of ${w.card} is already waived`;
        this.appendEvent("pmv.waived", w);
        return null;
      })
      .immediate();
  }

  /**
   * Records a `pmv.unwaived` event for a criterion whose waiver at the card's landed commit is in
   * force. Returns the refusal, or null when it was recorded; a refusal writes nothing.
   */
  unwaive(w: { card: string; criterion: number; reason: string; by: string }): string | null {
    return this.#db
      .transaction((): string | null => {
        const parsed = CardId.safeParse(w.card);
        const commit = parsed.success ? this.landingCommit(parsed.data) : null;
        if (commit === null) return `${w.card} has no landing`;
        if (!this.#waiversInForce(w.card, commit).has(w.criterion))
          return `criterion ${w.criterion} of ${w.card} has no waiver at ${commit.slice(0, 12)}`;
        this.appendEvent("pmv.unwaived", { ...w, commit });
        return null;
      })
      .immediate();
  }

  /**
   * True when the newest `verify.reopened` of the card has no `verify.started` after it: the
   * reopen still waits for its verifier, so a second one would change nothing.
   */
  reopenWaitsForVerifier(card: string): boolean {
    const last = this.cardEventsOfKind(card, "verify.reopened", "verify.started").at(-1);
    return last?.kind === "verify.reopened";
  }

  /**
   * Records `verify.reopened`. The reopen is how a CANNOT_JUDGE report is handled, so it does not
   * wait for the report's team lead notice; it ends that report. It writes nothing when the
   * card's newest reopen still waits for its verifier. Returns null unless the card passed.
   */
  reopenVerification(card: string, reason: string, by: string, cause?: string): string | null {
    return this.reopenVerificationNoted(card, reason, by, cause).refused;
  }

  /** `reopenVerification`, and whether this call wrote the event (read in the same transaction). */
  reopenVerificationNoted(
    card: string,
    reason: string,
    by: string,
    cause?: string,
  ): { refused: string | null; written: boolean } {
    return this.#db
      .transaction((): { refused: string | null; written: boolean } => {
        const parsed = CardId.safeParse(card);
        const commit = parsed.success ? this.landingCommit(parsed.data) : null;
        const verdict = commit === null ? null : this.getPmvVerdict(card, commit);
        if (commit !== null && verdict?.verdict === "PASS") {
          const passId =
            this.cardEventsOfKind(card, "pmv.verdict")
              .filter((e) => e.data.commit === commit)
              .at(-1)?.id ?? 0;
          const newer = this.cardEventsOfKind(card, "verify.reopened").some((e) => e.id > passId);
          if (!newer && this.#waiversInForce(card, commit).size === 0)
            return {
              refused: `${card} is not reopened: its landed commit ${commit.slice(0, 12)} passed at ${new Date(verdict.at).toISOString()}`,
              written: false,
            };
        }
        if (this.reopenWaitsForVerifier(card)) return { refused: null, written: false };
        this.appendEvent("verify.reopened", { card, reason, by, cause: cause ?? null });
        return { refused: null, written: true };
      })
      .immediate();
  }

  /** True when any message, to any address, starts with `prefix`. */
  hasMessageStarting(prefix: string): boolean {
    return (
      this.#db
        .query("SELECT 1 FROM messages WHERE substr(text, 1, length($prefix)) = $prefix LIMIT 1")
        .get({ prefix }) !== null
    );
  }

  /** Every ask to `addr`, answered or not, open or closed, oldest first. */
  asksTo(addr: string): MessageRow[] {
    const rows = this.#db
      .query(
        "SELECT * FROM messages INDEXED BY messages_to WHERE type = 'ask' AND to_addr = $addr ORDER BY id",
      )
      .all({ addr });
    return rows.map(parseMessageRow);
  }

  /** Asks from or to any of `addrs`, oldest first, open or closed. */
  asksOf(addrs: readonly string[]): MessageRow[] {
    return this.messagesWhere(
      `type = 'ask' AND
       (to_addr IN (SELECT value FROM json_each($a)) OR from_addr IN (SELECT value FROM json_each($a)))`,
      addrs,
    );
  }

  /** The ids of the cards `devd poll` has told the project's tech lead about. */
  toldReadyCards(project: string): string[] {
    const rows = this.#db
      .query("SELECT card_id FROM ready_tells WHERE project = $project ORDER BY card_id")
      .all({ project });
    return z
      .array(z.strictObject({ card_id: z.string() }))
      .parse(rows)
      .map((r) => r.card_id);
  }

  /**
   * Stores the `tell` to the project's tech lead and the row that remembers it, in one
   * transaction. Throws, and stores nothing, when the card already has a row.
   */
  recordReadyTell(project: string, cardId: string, text: string): number {
    return this.#db
      .transaction((): number => {
        const id = this.addDevdMessage({
          kind: "card-ready",
          type: "message",
          from: "poll",
          to: `tl:${project}`,
          text,
        });
        this.#db
          .query(
            `INSERT INTO ready_tells (project, card_id, message_id, told_at)
             VALUES ($project, $cardId, $id, $at)`,
          )
          .run({ project, cardId, id, at: this.#clock.now() });
        return id;
      })
      .immediate();
  }

  /** Deletes the project's told-card rows for cards not in `keep`. */
  forgetReadyTells(project: string, keep: readonly string[]): void {
    this.#db
      .query(
        `DELETE FROM ready_tells WHERE project = $project
           AND card_id NOT IN (SELECT value FROM json_each($keep))`,
      )
      .run({ project, keep: JSON.stringify(keep) });
  }

  /**
   * Starts an outage of the project: one `tell` to the owner and the row that remembers
   * it, in one transaction. Returns false, and stores nothing, when one is already open.
   */
  openOutage(project: string, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        const open = this.#db
          .query("SELECT 1 AS x FROM poll_outages WHERE project = $project")
          .get({ project });
        if (open !== null) return false;
        const id = this.addDevdMessage({
          kind: "tracker-outage",
          type: "message",
          from: "poll",
          to: "owner",
          text,
        });
        this.#db
          .query(
            "INSERT INTO poll_outages (project, message_id, since) VALUES ($project, $id, $at)",
          )
          .run({ project, id, at: this.#clock.now() });
        return true;
      })
      .immediate();
  }

  /**
   * The connection's open follow-ups not yet told to a tech lead whose card has a
   * `card.done` or `card.blocked` event or a stored pmv verdict, oldest first.
   */
  followupsToTell(connection: string): FollowupRow[] {
    const rows = this.#db.query(FOLLOWUPS_TO_TELL_SQL).all({ connection });
    return z.array(FollowupRow).parse(rows);
  }

  /**
   * Stores the `tell` to the project's tech lead and the row that remembers it, in one
   * transaction. Returns false, and stores nothing, when the follow-up is no longer open
   * or a tech lead was told already. A row whose message went elsewhere is replaced.
   */
  recordFollowupTell(project: string, followupId: number, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        const open = this.#db
          .query(
            `SELECT 1 AS x FROM followups f
             WHERE f.id = $followupId AND f.status = 'open'
               AND ${NOT_TOLD_TL}`,
          )
          .get({ followupId });
        if (open === null) return false;
        const id = this.addDevdMessage({
          kind: "followup",
          type: "message",
          from: "poll",
          to: `tl:${project}`,
          text,
        });
        this.#db
          .query(
            `INSERT OR REPLACE INTO followup_tells (followup_id, message_id, told_at)
             VALUES ($followupId, $id, $at)`,
          )
          .run({ followupId, id, at: this.#clock.now() });
        return true;
      })
      .immediate();
  }

  /**
   * Tells the project's tech lead about several follow-ups in one message and one
   * transaction. Each follow-up that is still open and not told to a tech lead gets a tell row holding
   * the shared message id. The others are left out of the text. One follow-up keeps its
   * own line as the text; more get a count line first. Returns the rows written, and
   * sends no message when none remain.
   */
  recordFollowupTellDigest(
    project: string,
    lines: readonly { readonly id: number; readonly line: string }[],
  ): number {
    return this.#db
      .transaction((): number => {
        const stmt = this.#db.query(
          `SELECT 1 AS x FROM followups f
           WHERE f.id = $followupId AND f.status = 'open'
             AND ${NOT_TOLD_TL}`,
        );
        const live = lines.filter((l) => stmt.get({ followupId: l.id }) !== null);
        if (live.length === 0) return 0;
        const body = live.map((l) => l.line).join("\n");
        const text = live.length === 1 ? body : `${live.length} new follow-ups:\n${body}`;
        const id = this.addDevdMessage({
          kind: "followup",
          type: "message",
          from: "poll",
          to: `tl:${project}`,
          text,
        });
        const at = this.#clock.now();
        for (const l of live) {
          this.#db
            .query(
              `INSERT OR REPLACE INTO followup_tells (followup_id, message_id, told_at)
               VALUES ($followupId, $id, $at)`,
            )
            .run({ followupId: l.id, id, at });
        }
        return live.length;
      })
      .immediate();
  }

  /**
   * The connection's open follow-ups whose tech lead was told at least `olderThanMs`
   * ago, whose tell the tech lead has not acked and whose owner was not told yet, oldest
   * first. Exactly that old is due.
   */
  followupsDueForOwner(connection: string, olderThanMs: number): FollowupRow[] {
    const rows = this.#db
      .query(
        `SELECT ${FOLLOWUP_F_COLUMNS} FROM followups f
         JOIN followup_tells t ON t.followup_id = f.id
         JOIN messages m ON m.id = t.message_id
         WHERE f.connection = $connection AND f.status = 'open'
           AND t.owner_told_at IS NULL AND t.told_at <= $cutoff
           AND m.acked_at IS NULL
         ORDER BY f.id`,
      )
      .all({ connection, cutoff: this.#clock.now() - olderThanMs });
    return z.array(FollowupRow).parse(rows);
  }

  /**
   * Stores the `tell` to the owner and marks the tell row, in one transaction. Returns
   * false, and stores nothing, when the follow-up is no longer open, the owner was told or
   * the tech lead acked the tell.
   */
  /** The incident row of a failing check in a repo, or null. */
  baseRed(repo: string, check: string): BaseRedRow | null {
    const row = this.#db
      .query("SELECT * FROM base_red WHERE repo = ? AND check_id = ?")
      .get(repo, check);
    return row === null ? null : BaseRedRow.parse(row);
  }

  /**
   * The open incident that holds a card: its newest `verify.held` event is newer than its
   * newest passed attempt, and its repo has an open row for one of the checks. Null otherwise.
   */
  baseRedHoldOf(card: string): BaseRedRow | null {
    const events = this.cardEventsOfKind(card, "verify.held", "verify.attempt");
    const held = events.findLast((e) => e.kind === "verify.held");
    if (held === undefined) return null;
    const passed = events.findLast(
      (e) => e.kind === "verify.attempt" && e.data.outcome === "passed",
    );
    if (passed !== undefined && passed.id > held.id) return null;
    const { repo, checks } = held.data;
    if (typeof repo !== "string" || !Array.isArray(checks)) return null;
    return this.openBaseRed(repo).find((r) => checks.includes(r.check_id)) ?? null;
  }

  /** The cards that the open incident of a check holds now, in the order they were held. */
  baseRedHeldCards(repo: string, check: string): string[] {
    const cards = new Set<string>();
    for (const e of this.eventsOfKind("verify.held")) {
      const { card, checks } = e.data;
      if (e.data.repo === repo && typeof card === "string" && Array.isArray(checks)) {
        if (checks.includes(check)) cards.add(card);
      }
    }
    return [...cards].filter((c) => this.baseRedHoldOf(c)?.check_id === check);
  }

  /** The check file of the newest verify of a card that a red base held; null when none is recorded. */
  heldCheckPath(card: string): string | null {
    const held = this.eventsOfKind("verify.held").filter(
      (e) => e.data.card === card && typeof e.data.check_path === "string",
    );
    const path = held.at(-1)?.data.check_path;
    return typeof path === "string" ? path : null;
  }

  /** The folders that the Engineer sessions of a card ran in, newest first. */
  engineerCwds(card: string): string[] {
    const rows = this.#db
      .query(
        `SELECT cwd FROM sessions WHERE role = 'engineer' AND card_id = $card ORDER BY rowid DESC`,
      )
      .all({ card });
    return z
      .array(z.strictObject({ cwd: z.string() }))
      .parse(rows)
      .map((r) => r.cwd);
  }

  /** The open incident rows, oldest first; of one repo when `repo` is given. */
  openBaseRed(repo?: string): BaseRedRow[] {
    const rows = this.#db
      .query(
        `SELECT * FROM base_red WHERE state = 'open' AND ($repo IS NULL OR repo = $repo)
         ORDER BY first_seen_at, repo, check_id`,
      )
      .all({ repo: repo ?? null });
    return z.array(BaseRedRow).parse(rows);
  }

  /**
   * Opens the incident of a check, or opens a released one again; false when it is already open or
   * when the request names a commit the incident already held: a late retry cannot reopen it.
   */
  openBaseRedRow(repo: string, commit: string, check: string, evidence: string): boolean {
    const now = this.#clock.now();
    const res = this.#db
      .query(
        `INSERT INTO base_red (repo, base_commit, check_id, state, first_seen_at, evidence)
         VALUES (?, ?, ?, 'open', ?, ?)
         ON CONFLICT (repo, check_id) DO UPDATE SET base_commit = excluded.base_commit,
           state = 'open', first_seen_at = excluded.first_seen_at, released_at = NULL,
           released_by = NULL, evidence = excluded.evidence
         WHERE base_red.state = 'released' AND base_red.base_commit != excluded.base_commit
           AND NOT EXISTS (
             SELECT 1 FROM events WHERE kind IN ('main.red', 'main.red.moved')
               AND json_extract(data, '$.repo') = excluded.repo
               AND json_extract(data, '$.check') = excluded.check_id
               AND json_extract(data, '$.commit') = excluded.base_commit)`,
      )
      .run(repo, commit, check, now, evidence);
    return res.changes > 0;
  }

  /** Moves an open incident to a newer commit that still fails the check. */
  moveBaseRed(repo: string, check: string, commit: string, evidence: string): void {
    const res = this.#db
      .query(
        `UPDATE base_red SET base_commit = ?, evidence = ? WHERE repo = ? AND check_id = ? AND state = 'open'`,
      )
      .run(commit, evidence, repo, check);
    if (res.changes === 0) return;
    // A commit the incident passed through stays known, so a late open for it cannot reopen it.
    this.appendEvent("main.red.moved", { repo, check, commit });
  }

  /** Releases an open incident at the commit where the check passes. */
  releaseBaseRed(repo: string, check: string, commit: string): boolean {
    const res = this.#db
      .query(
        `UPDATE base_red SET state = 'released', released_at = ?, released_by = ?
         WHERE repo = ? AND check_id = ? AND state = 'open'`,
      )
      .run(this.#clock.now(), commit, repo, check);
    return res.changes > 0;
  }

  /** The stored answer of a check on a commit: true when it failed there; null when never run. */
  baseCheck(repo: string, commit: string, check: string): boolean | null {
    const row = this.#db
      .query<{ failed: number }, [string, string, string]>(
        "SELECT failed FROM base_check WHERE repo = ? AND commit_sha = ? AND check_id = ?",
      )
      .get(repo, commit, check);
    return row === null ? null : row.failed === 1;
  }

  /** Stores the answer of a check on a commit; the first answer stays. */
  putBaseCheck(repo: string, commit: string, check: string, failed: boolean): void {
    this.#db
      .query(
        `INSERT OR IGNORE INTO base_check (repo, commit_sha, check_id, failed, run_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(repo, commit, check, failed ? 1 : 0, this.#clock.now());
  }

  /**
   * The last CI read of a pushed commit: when, whether its result is final, and how many checks
   * it found (null when unknown).
   */
  ciRead(
    repo: string,
    commit: string,
  ): { readonly at: number; readonly done: boolean; readonly checks: number | null } | null {
    const row = this.#db
      .query<{ read_at: number; done: number; checks: number | null }, [string, string]>(
        "SELECT read_at, done, checks FROM ci_reads WHERE repo = ? AND commit_sha = ?",
      )
      .get(repo, commit);
    return row === null ? null : { at: row.read_at, done: row.done === 1, checks: row.checks };
  }

  /**
   * Records a CI read of a pushed commit; `done` stops all later reads of it. `checks` is the
   * number of checks the read found, or null when the read failed.
   */
  recordCiRead(
    repo: string,
    commit: string,
    at: number,
    done: boolean,
    checks: number | null = null,
  ): void {
    this.#db
      .query(
        `INSERT INTO ci_reads (repo, commit_sha, read_at, done, checks) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo, commit_sha) DO UPDATE
           SET read_at = excluded.read_at, done = excluded.done, checks = excluded.checks`,
      )
      .run(repo, commit, at, done ? 1 : 0, checks);
  }

  recordFollowupOwnerTell(_project: string, followupId: number, text: string): boolean {
    return this.#db
      .transaction((): boolean => {
        const due = this.#db
          .query(
            `SELECT 1 AS x FROM followups f
             JOIN followup_tells t ON t.followup_id = f.id
             JOIN messages m ON m.id = t.message_id
             WHERE f.id = $followupId AND f.status = 'open' AND t.owner_told_at IS NULL
               AND m.acked_at IS NULL`,
          )
          .get({ followupId });
        if (due === null) return false;
        const id = this.addDevdMessage({
          kind: "followup-unanswered",
          type: "message",
          from: "poll",
          to: "owner",
          text,
        });
        this.#db
          .query(
            `UPDATE followup_tells SET owner_message_id = $id, owner_told_at = $at
             WHERE followup_id = $followupId`,
          )
          .run({ followupId, id, at: this.#clock.now() });
        return true;
      })
      .immediate();
  }

  /** Ends the project's outage, if one is open. */
  clearOutage(project: string): void {
    this.#db.query("DELETE FROM poll_outages WHERE project = $project").run({ project });
  }

  private messagesWhere(where: string, addrs: readonly string[]): MessageRow[] {
    const rows = this.#db
      .query(`SELECT * FROM messages WHERE ${where} ORDER BY id`)
      .all({ a: JSON.stringify(addrs) });
    return rows.map(parseMessageRow);
  }
}

// Each poll logs the calls and wall time of each store method.
timeMethods(Store.prototype);

/** The key of a handoff in the set `Store.landedHandoffs` returns. */
export const handoffKey = (card: string, commit: string): string => `${card}\n${commit}`;

/** The reads of the events of one landing: the store itself, or one snapshot of many cards. */
export type LandedEvents = Pick<Store, "landedEventsOfKind">;
