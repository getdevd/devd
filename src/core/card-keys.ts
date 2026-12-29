import type { Database } from "bun:sqlite";
import { z } from "zod";
import { type NamespaceConfig, namespacesReading, projectNamespace } from "./card-namespaces.ts";
import { cardKey, LinearId, parseCardKey, UNRESOLVED_NAMESPACE } from "./ids.ts";

/**
 * What the key migration reads from the config (D7): the namespace of each project, of each
 * connection, and the namespaces that read each team key.
 */
export type CardKeyWorld = {
  /** Namespace of a configured project that has a connection. */
  readonly projectNamespace: ReadonlyMap<string, string>;
  /** Namespace of a configured connection, by its name. */
  readonly connectionNamespace: ReadonlyMap<string, string>;
  /** The namespaces that read a team key today (D3). */
  readonly readers: (team: string) => readonly string[];
};

/** A world with no project and no connection: every id that needs evidence becomes `unresolved_`. */
const EMPTY_WORLD: CardKeyWorld = {
  projectNamespace: new Map(),
  connectionNamespace: new Map(),
  readers: () => [],
};

type WorldConfig = NamespaceConfig;

/** The migration's view of a loaded config. */
export function worldOf(config: WorldConfig | undefined): CardKeyWorld {
  if (config === undefined) return EMPTY_WORLD;
  const projects = new Map<string, string>();
  for (const name of Object.keys(config.projects ?? {})) {
    const ns = projectNamespace(config, name);
    if (ns !== undefined) projects.set(name, ns);
  }
  const connections = new Map<string, string>();
  for (const [name, c] of Object.entries(config.connections ?? {}))
    connections.set(name, c.kind === "linear" ? c.workspace : `file-${name}`);
  return {
    projectNamespace: projects,
    connectionNamespace: connections,
    readers: (team) => [...namespacesReading(config, team).keys()],
  };
}

const ADDRESS = /^(eng|ver):(.+)$/;
const TEAM_OF = /^([A-Z][A-Z0-9]*)-\d+$/;

const NameRow = z.looseObject({ name: z.string() });
const CountRow = z.object({ n: z.number() });
const ValueRow = z.object({ v: z.string().nullable() });
const NamesRow = z.array(z.object({ name: z.string() }));

/** The JSON object the audit event holds. */
export type CardKeyAudit = {
  readonly version: string;
  readonly before: Record<string, number>;
  readonly after: Record<string, number>;
  readonly inferred: Record<string, number>;
  readonly unresolved: Record<string, number>;
};

const SessionRow = z.object({
  session_id: z.string(),
  name: z.string(),
  card_id: z.string(),
  project: z.string().nullable(),
  cwd: z.string(),
  status: z.string(),
});
type SessionRow = z.infer<typeof SessionRow>;

function qualify(namespace: string, id: string): string {
  if (namespace === UNRESOLVED_NAMESPACE) return `${UNRESOLVED_NAMESPACE}_${id}`;
  return LinearId.safeParse(id).success ? cardKey(namespace, id) : `${UNRESOLVED_NAMESPACE}_${id}`;
}

function tableNames(db: Database): string[] {
  return NamesRow.parse(
    db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all(),
  ).map((t) => t.name);
}

function tablesWith(db: Database, column: string): string[] {
  return tableNames(db).filter((t) =>
    db
      .query(`PRAGMA table_info("${t}")`)
      .all()
      .some((c) => NameRow.parse(c).name === column),
  );
}

function countAll(db: Database): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of tableNames(db))
    out[t] = CountRow.parse(db.query(`SELECT count(*) AS n FROM "${t}"`).get()).n;
  return out;
}

/** The ids of the inventory: every bare value that names a card. */
function collectIds(db: Database, cardIdTables: readonly string[], keepKeys = false): Set<string> {
  const ids = new Set<string>();
  const add = (sql: string): void => {
    for (const row of db.query(sql).all()) {
      const v = ValueRow.parse(row).v;
      if (v !== null && v !== "") ids.add(v);
    }
  };
  for (const t of cardIdTables) add(`SELECT DISTINCT card_id AS v FROM "${t}"`);
  add("SELECT DISTINCT filed_card AS v FROM followups");
  add("SELECT DISTINCT card AS v FROM spec_decision_lookup");
  add("SELECT DISTINCT card AS v FROM spec_evidence_attempts");
  add(
    `SELECT DISTINCT json_extract(data, '$.card') AS v FROM events
     WHERE json_valid(data) AND json_type(data, '$.card') = 'text'`,
  );
  add(
    `SELECT DISTINCT e.value AS v FROM events, json_each(events.data, '$.cards') e
     WHERE json_valid(events.data) AND json_type(events.data, '$.cards') = 'array' AND e.type = 'text'`,
  );
  add(
    "SELECT DISTINCT e.value AS v FROM gaps, json_each(gaps.cards) e WHERE json_valid(gaps.cards) AND e.type = 'text'",
  );
  for (const sql of [
    "SELECT DISTINCT from_addr AS v FROM messages",
    "SELECT DISTINCT to_addr AS v FROM messages",
    "SELECT DISTINCT name AS v FROM first_prompts",
    "SELECT DISTINCT name AS v FROM sessions WHERE card_id IS NOT NULL",
  ])
    for (const row of db.query(sql).all()) {
      const id = ADDRESS.exec(ValueRow.parse(row).v ?? "")?.[2];
      if (id !== undefined) ids.add(id);
    }
  if (!keepKeys) for (const v of [...ids]) if (parseCardKey(v) !== null) ids.delete(v);
  return ids;
}

function sessionNamespace(world: CardKeyWorld, s: { project: string | null }): string | undefined {
  return s.project === null ? undefined : world.projectNamespace.get(s.project);
}

/** The namespaces that tracker caches and sessions name for each id. */
function evidenceOf(
  db: Database,
  world: CardKeyWorld,
  sessions: readonly SessionRow[],
): Map<string, Set<string>> {
  const evidence = new Map<string, Set<string>>();
  const note = (id: string, ns: string): void => {
    const set = evidence.get(id) ?? new Set<string>();
    set.add(ns);
    evidence.set(id, set);
  };
  const cached = z
    .array(z.object({ connection: z.string(), linear_id: z.string() }))
    .parse(db.query("SELECT connection, linear_id FROM tracker_cards").all());
  for (const c of cached)
    note(c.linear_id, world.connectionNamespace.get(c.connection) ?? `?${c.connection}`);
  for (const s of sessions) {
    const ns = sessionNamespace(world, s);
    if (ns !== undefined) note(s.card_id, ns);
  }
  return evidence;
}

/** D7 (2) and (3) for one id: its namespace, and whether (2) inferred it where two read the team. */
function namespaceOfId(
  world: CardKeyWorld,
  id: string,
  set: ReadonlySet<string>,
): { ns: string; inferred: boolean } {
  const team = TEAM_OF.exec(id)?.[1];
  const readers = team === undefined ? [] : world.readers(team);
  const [only] = [...set];
  if (set.size === 1 && only !== undefined && !only.startsWith("?"))
    return { ns: only, inferred: readers.length > 1 };
  const [reader] = readers;
  if (set.size === 0 && readers.length === 1 && reader !== undefined)
    return { ns: reader, inferred: false };
  return { ns: UNRESOLVED_NAMESPACE, inferred: false };
}

function resolveIds(
  db: Database,
  world: CardKeyWorld,
  ids: ReadonlySet<string>,
  sessions: readonly SessionRow[],
): { keyOf: Map<string, string>; inferred: Set<string> } {
  const evidence = evidenceOf(db, world, sessions);
  const keyOf = new Map<string, string>();
  const inferred = new Set<string>();
  for (const id of ids) {
    const found = namespaceOfId(world, id, evidence.get(id) ?? new Set<string>());
    keyOf.set(id, qualify(found.ns, id));
    if (found.inferred) inferred.add(id);
  }
  return { keyOf, inferred };
}

/** D7 (1): a session row's key: its own project's namespace, else the key of its id. */
function sessionKey(
  world: CardKeyWorld,
  keyOf: ReadonlyMap<string, string>,
  s: SessionRow,
): string {
  const ns = sessionNamespace(world, s);
  return ns === undefined ? (keyOf.get(s.card_id) ?? s.card_id) : qualify(ns, s.card_id);
}

function rewriteSessions(
  db: Database,
  world: CardKeyWorld,
  keyOf: ReadonlyMap<string, string>,
  sessions: readonly SessionRow[],
): void {
  for (const s of sessions) {
    const key = sessionKey(world, keyOf, s);
    const m = ADDRESS.exec(s.name);
    const name = m?.[2] === s.card_id ? `${m[1]}:${key}` : s.name;
    db.query("UPDATE sessions SET card_id = ?, name = ? WHERE session_id = ?").run(
      key,
      name,
      s.session_id,
    );
  }
}

/** A worktree row whose path is the cwd of sessions of its card, all of one namespace, gets it. */
function rewriteWorktrees(
  db: Database,
  world: CardKeyWorld,
  sessions: readonly SessionRow[],
): void {
  const rows = z
    .array(
      z.object({
        card_id: z.string(),
        machine: z.string(),
        repo_key: z.string(),
        path: z.string(),
      }),
    )
    .parse(db.query("SELECT card_id, machine, repo_key, path FROM worktrees").all());
  for (const w of rows) {
    const spaces = new Set(
      sessions
        .filter((s) => s.card_id === w.card_id && s.cwd === w.path)
        .map((s) => sessionNamespace(world, s)),
    );
    const [ns] = [...spaces];
    if (spaces.size !== 1 || ns === undefined) continue;
    db.query(
      "UPDATE worktrees SET card_id = ? WHERE card_id = ? AND machine = ? AND repo_key = ? AND path = ?",
    ).run(qualify(ns, w.card_id), w.card_id, w.machine, w.repo_key, w.path);
  }
}

function linkedNamespace(
  world: CardKeyWorld,
  byId: ReadonlyMap<string, SessionRow>,
  row: { session_id: string | null; card_id: string | null },
): string | undefined {
  const s = row.session_id === null ? undefined : byId.get(row.session_id);
  if (s === undefined || s.card_id !== row.card_id) return undefined;
  return sessionNamespace(world, s);
}

/** A row that names a session of its card takes that session's namespace. */
function rewriteLinkedRows(
  db: Database,
  world: CardKeyWorld,
  cardIdTables: readonly string[],
  sessions: readonly SessionRow[],
): void {
  const byId = new Map(sessions.map((s) => [s.session_id, s]));
  for (const table of tablesWith(db, "session_id")) {
    if (table === "sessions" || !cardIdTables.includes(table)) continue;
    const rows = z
      .array(
        z.object({
          rid: z.number(),
          session_id: z.string().nullable(),
          card_id: z.string().nullable(),
        }),
      )
      .parse(db.query(`SELECT rowid AS rid, session_id, card_id FROM "${table}"`).all());
    for (const r of rows) {
      const ns = linkedNamespace(world, byId, r);
      if (ns === undefined || r.card_id === null) continue;
      db.query(`UPDATE "${table}" SET card_id = ? WHERE rowid = ?`).run(
        qualify(ns, r.card_id),
        r.rid,
      );
    }
  }
}

const REWRITE_EVENT_CARD = `UPDATE events SET data = json_set(data, '$.card',
    (SELECT key FROM card_key_map WHERE bare = json_extract(events.data, '$.card')))
  WHERE json_valid(data) AND json_type(data, '$.card') = 'text'
    AND json_extract(data, '$.card') IN (SELECT bare FROM card_key_map)`;

const REWRITE_EVENT_CARDS = `UPDATE events SET data = json_set(data, '$.cards',
    (SELECT json_group_array(coalesce((SELECT key FROM card_key_map WHERE bare = e.value), e.value))
       FROM json_each(events.data, '$.cards') e))
  WHERE json_valid(data) AND json_type(data, '$.cards') = 'array'
    AND EXISTS (SELECT 1 FROM json_each(events.data, '$.cards') e
                WHERE e.value IN (SELECT bare FROM card_key_map))`;

const REWRITE_GAP_CARDS = `UPDATE gaps SET cards =
    (SELECT json_group_array(coalesce((SELECT key FROM card_key_map WHERE bare = e.value), e.value))
       FROM json_each(gaps.cards) e)
  WHERE json_valid(cards)
    AND EXISTS (SELECT 1 FROM json_each(gaps.cards) e WHERE e.value IN (SELECT bare FROM card_key_map))`;

const ADDRESS_COLUMNS: readonly (readonly [string, string])[] = [
  ["messages", "from_addr"],
  ["messages", "to_addr"],
  ["first_prompts", "name"],
];

function rewriteAddresses(db: Database, keyOf: ReadonlyMap<string, string>): void {
  const address = (value: string): string => {
    const m = ADDRESS.exec(value);
    const key = m?.[2] === undefined ? undefined : keyOf.get(m[2]);
    return m !== null && key !== undefined ? `${m[1]}:${key}` : value;
  };
  for (const [table, column] of ADDRESS_COLUMNS)
    for (const row of db.query(`SELECT DISTINCT ${column} AS v FROM ${table}`).all()) {
      const v = ValueRow.parse(row).v ?? "";
      const next = address(v);
      if (next !== v)
        db.query(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(next, v);
    }
}

/** Rewrites the rest by the key of the id: plain columns, JSON fields and session addresses. */
function rewriteByMap(
  db: Database,
  cardIdTables: readonly string[],
  keyOf: ReadonlyMap<string, string>,
): void {
  const swap = (table: string, column: string): void => {
    db.run(
      `UPDATE OR IGNORE "${table}" SET ${column} = (SELECT key FROM card_key_map WHERE bare = "${table}".${column})
       WHERE ${column} IN (SELECT bare FROM card_key_map)`,
    );
  };
  for (const t of cardIdTables) swap(t, "card_id");
  swap("followups", "filed_card");
  swap("spec_decision_lookup", "card");
  swap("spec_evidence_attempts", "card");
  db.run(REWRITE_EVENT_CARD);
  db.run(REWRITE_EVENT_CARDS);
  db.run(REWRITE_GAP_CARDS);
  rewriteAddresses(db, keyOf);
  resetFolds(db);
}

/**
 * Drops every cached fold row. A fold keys its state by the card field of event data, which the
 * rewrite above changed; the next read rebuilds each fold from the events.
 */
export function resetFolds(db: Database): void {
  const has = db
    .query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE name = 'event_folds'")
    .get();
  if ((has?.n ?? 0) > 0) db.run("DELETE FROM event_folds");
}

/** Counts of the rows that hold an `unresolved_` key, and of the ids that (2) inferred. */
function auditCounts(
  db: Database,
  cardIdTables: readonly string[],
  keyOf: ReadonlyMap<string, string>,
  inferred: ReadonlySet<string>,
): { unresolved: Record<string, number>; inferred: Record<string, number> } {
  const unresolved: Record<string, number> = {};
  const inferredCounts: Record<string, number> = {};
  const inferredKeys = new Map([...inferred].map((id) => [keyOf.get(id) ?? id, id]));
  for (const t of cardIdTables) {
    const rows = z
      .array(z.object({ k: z.string().nullable(), n: z.number() }))
      .parse(db.query(`SELECT card_id AS k, count(*) AS n FROM "${t}" GROUP BY card_id`).all());
    for (const { k, n } of rows) {
      if (k === null) continue;
      if (k.startsWith(`${UNRESOLVED_NAMESPACE}_`)) unresolved[k] = (unresolved[k] ?? 0) + n;
      const id = inferredKeys.get(k);
      if (id !== undefined) inferredCounts[id] = (inferredCounts[id] ?? 0) + n;
    }
  }
  return { unresolved, inferred: inferredCounts };
}

/**
 * D7: rewrites every card id of the store to `<namespace>_<id>`, in the caller's transaction.
 * Row evidence (a session's own project) comes first, then the evidence set of the id, else
 * `unresolved_<id>`. A live session that would become `unresolved_` throws, so the caller rolls
 * back. Returns null when the store holds no card value (a new store): no audit event then.
 */
export function migrateCardKeys(
  db: Database,
  world: CardKeyWorld,
  version: string,
  now: number,
): CardKeyAudit | null {
  const cardIdTables = tablesWith(db, "card_id");
  const before = countAll(db);
  const ids = collectIds(db, cardIdTables);
  if (ids.size === 0) return null;
  const sessions = z
    .array(SessionRow)
    .parse(
      db
        .query(
          "SELECT session_id, name, card_id, project, cwd, status FROM sessions WHERE card_id IS NOT NULL",
        )
        .all(),
    );
  const { keyOf, inferred } = resolveIds(db, world, ids, sessions);
  for (const s of sessions) {
    if (s.status !== "gone" && sessionKey(world, keyOf, s).startsWith(`${UNRESOLVED_NAMESPACE}_`))
      throw new Error(
        `card key migration: live session ${s.session_id} (${s.name}) of card ${s.card_id} has no project that names its workspace`,
      );
  }
  db.run("CREATE TEMP TABLE card_key_map (bare TEXT PRIMARY KEY, key TEXT NOT NULL) WITHOUT ROWID");
  try {
    const insert = db.query("INSERT INTO card_key_map (bare, key) VALUES (?, ?)");
    for (const [bare, key] of keyOf) insert.run(bare, key);
    rewriteSessions(db, world, keyOf, sessions);
    rewriteWorktrees(db, world, sessions);
    rewriteLinkedRows(db, world, cardIdTables, sessions);
    rewriteByMap(db, cardIdTables, keyOf);
  } finally {
    db.run("DROP TABLE IF EXISTS card_key_map");
  }
  const counts = auditCounts(db, cardIdTables, keyOf, inferred);
  const audit: CardKeyAudit = {
    version,
    before,
    after: { ...countAll(db), events: (before.events ?? 0) + 1 },
    ...counts,
  };
  db.query("INSERT INTO events (at, kind, data) VALUES (?, 'store.card-keys-migrated', ?)").run(
    now,
    JSON.stringify(audit),
  );
  return audit;
}

/**
 * Gives each stored key `unresolved_<id>` the key of the one workspace that holds a card with
 * that id, in the caller's transaction (migration 151). The evidence is the one `resolveIds` reads:
 * tracker caches and sessions with a project. A key whose id has no workspace or two stays as it
 * is. A row whose new key already exists is left alone, so no second card appears. Returns the
 * keys it rewrote.
 */
export function resolveUnresolvedKeys(db: Database, world: CardKeyWorld): string[] {
  const cardIdTables = tablesWith(db, "card_id");
  const prefix = `${UNRESOLVED_NAMESPACE}_`;
  const stored = [...collectIds(db, cardIdTables, true)].filter((v) => v.startsWith(prefix));
  if (stored.length === 0) return [];
  const ids = new Set(stored.map((k) => k.slice(prefix.length)));
  const sessions = z
    .array(SessionRow)
    .parse(
      db
        .query(
          "SELECT session_id, name, card_id, project, cwd, status FROM sessions WHERE card_id IS NOT NULL",
        )
        .all(),
    )
    .map((s) => ({ ...s, card_id: parseCardKey(s.card_id)?.id ?? s.card_id }));
  const { keyOf: byId } = resolveIds(db, world, ids, sessions);
  const evidence = evidenceOf(db, world, sessions);
  const keyOf = new Map<string, string>();
  for (const key of stored) {
    const id = key.slice(prefix.length);
    const next = byId.get(id);
    // A team reader alone is no evidence: only a tracker cache or a session names the workspace.
    if (evidence.get(id)?.size === 1 && next !== undefined && !next.startsWith(prefix))
      keyOf.set(key, next);
  }
  if (keyOf.size === 0) return [];
  db.run("CREATE TEMP TABLE card_key_map (bare TEXT PRIMARY KEY, key TEXT NOT NULL) WITHOUT ROWID");
  try {
    const insert = db.query("INSERT INTO card_key_map (bare, key) VALUES (?, ?)");
    for (const [bare, key] of keyOf) insert.run(bare, key);
    rewriteByMap(db, cardIdTables, keyOf);
    for (const [bare, key] of keyOf)
      for (const role of ["eng", "ver"])
        db.query("UPDATE sessions SET name = ? WHERE name = ? AND card_id = ?").run(
          `${role}:${key}`,
          `${role}:${bare}`,
          key,
        );
  } finally {
    db.run("DROP TABLE IF EXISTS card_key_map");
  }
  return [...keyOf.keys()];
}
