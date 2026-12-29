import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";

/** Row counts of a store as seen on HQ (the sizes named on the card). */
export type HqShape = {
  readonly sessions: number;
  readonly events: number;
  readonly messages: number;
  readonly session_buckets: number;
  readonly segment_messages: number;
  readonly review_verdicts: number;
  readonly log_files: number;
};

export const HQ_SHAPE: HqShape = {
  sessions: 1_200,
  events: 50_000,
  messages: 8_000,
  session_buckets: 6_800,
  segment_messages: 7_700,
  review_verdicts: 2_000,
  log_files: 4_276,
};

export const SMALL_SHAPE: HqShape = {
  sessions: 12,
  events: 120,
  messages: 20,
  session_buckets: 24,
  segment_messages: 30,
  review_verdicts: 6,
  log_files: 5,
};

const NOW = 1_700_000_000_000;
const LIVE = 5;
const KINDS: readonly string[] = ["card.done", "session.exit", "session.start", "tick.pass"];

export function sessionIdOf(i: number): string {
  return `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
}

/** One expected output row of `devd sessions --json`, as built from the fixture. */
export type ExpectedRow = { name: string; machine: string; state: string };

/** Sessions 0 .. n-LIVE-1 are ended Engineers of card C-i; the last LIVE are running TLs. */
function insertSessions(db: Database, shape: HqShape, worktree: string): ExpectedRow[] {
  const ins = db.query(
    `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
       cwd, status, started_at, final_usage_at, exit_reason)
     VALUES ($id, $name, $role, $card, 'p1', 'hq', 'fake', $id, $cwd, $status, $at, $final, $reason)`,
  );
  const seg = db.query(
    `INSERT INTO session_segments (session_id, started_at, role, card_id, project)
     VALUES ($id, $at, $role, $card, 'p1')`,
  );
  const expected: ExpectedRow[] = [];
  for (let i = 0; i < shape.sessions; i++) {
    const live = i >= shape.sessions - LIVE;
    const role = live ? "tl" : "engineer";
    const card = live ? `T-${i}` : `C-${i}`;
    const name = `${live ? "tl" : "eng"}:${card}`;
    const status = live ? "running" : "gone";
    const at = NOW - (shape.sessions - i) * 60_000;
    const reason = i % 7 === 0 ? "blocked" : "done";
    const id = sessionIdOf(i);
    ins.run({
      id,
      name,
      role,
      card,
      cwd: worktree,
      status,
      at,
      final: live ? null : at + 1_000,
      reason: live ? null : reason,
    });
    seg.run({ id, at, role, card });
    expected.push({ name, machine: "hq", state: status });
  }
  return expected;
}

function insertEvents(db: Database, shape: HqShape): void {
  const ev = db.query("INSERT INTO events (at, kind, data) VALUES ($at, $kind, $data)");
  const ended = Math.max(1, shape.sessions - LIVE);
  for (let i = 0; i < shape.events; i++) {
    const s = i % ended;
    const kind = KINDS[i % KINDS.length] ?? "tick.pass";
    const data =
      kind === "tick.pass"
        ? { pass: i }
        : { session: sessionIdOf(s), card: `C-${s}`, reason: "stuck", n: i };
    ev.run({ at: NOW - (shape.events - i) * 1_000, kind, data: JSON.stringify(data) });
  }
}

function insertUsage(db: Database, shape: HqShape): void {
  const msg = db.query(
    `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at)
     VALUES ('message', 'hq/tl:T-1', 'hq/eng:C-1', $text, $at, $at)`,
  );
  for (let i = 0; i < shape.messages; i++) msg.run({ text: `message ${i}`, at: NOW + i });
  const bucket = db.query("INSERT INTO session_buckets VALUES ($id, $bucket, 1, 10, 20, 30, 40)");
  for (let i = 0; i < shape.session_buckets; i++) {
    const n = Math.floor(i / shape.sessions);
    bucket.run({ id: sessionIdOf(i % shape.sessions), bucket: `bucket-${n}` });
  }
  const sm = db.query(
    "INSERT INTO segment_messages (session_id, message_id, segment_id, model, at, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens) VALUES ($id, $mid, 1, 'claude-sonnet-5-5', $at, 1, 2, 3, 4)",
  );
  for (let i = 0; i < shape.segment_messages; i++)
    sm.run({ id: sessionIdOf(i % shape.sessions), mid: `m-${i}`, at: NOW + i });
  const rv = db.query(
    `INSERT INTO review_verdicts (card_id, base_commit, head_tree, round, verdict, findings, at)
     VALUES ($card, 'b', $tree, 1, 'PASS', '[]', $at)`,
  );
  for (let i = 0; i < shape.review_verdicts; i++)
    rv.run({ card: `C-${i % shape.sessions}`, tree: `t${i}`, at: NOW + i });
}

/**
 * Builds `home/.devd` with a store and a log directory of the given shape. Returns the rows
 * `devd sessions --all --json` must print, in order. The last sessions are running; the
 * caller marks them running in its runner.
 */
export function buildHqShape(home: string, shape: HqShape, worktree: string): ExpectedRow[] {
  const dir = join(home, ".devd");
  mkdirSync(join(dir, "logs"), { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p1: { repo: "/r/o/one" } } }),
  );
  const dbPath = join(dir, "devd.db");
  const opened = Store.open(dbPath, new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  const db = new Database(dbPath, { strict: true });
  let expected: ExpectedRow[] = [];
  db.transaction(() => {
    expected = insertSessions(db, shape, worktree);
    insertEvents(db, shape);
    insertUsage(db, shape);
  })();
  db.close();
  for (let i = 0; i < shape.log_files; i++)
    writeFileSync(join(dir, "logs", `log-${i}.jsonl`), `{"n":${i}}\n`);
  return expected;
}
