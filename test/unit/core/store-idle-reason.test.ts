import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const row: NewSession = {
  session_id: ID,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: "devd-session-1",
  cwd: "/w/A-1",
  status: "running",
  started_at: 1_000,
};

function setup(over: Partial<NewSession> = {}) {
  const clock = new FakeClock(2_000);
  const res = Store.open(join(tempDir(), "devd.db"), clock);
  if (!res.ok) throw new Error(res.error.kind);
  const store = res.value;
  store.insertSession({ ...row, ...over });
  const at = (t: number, kind: string, card = "A-1") => {
    clock.advance(t - clock.now());
    store.appendEvent(kind, { card });
  };
  const idle = (t = 9_000) => {
    clock.advance(t - clock.now());
    store.setIdleSince(ID, 100);
  };
  const active = (t: number) => {
    clock.advance(t - clock.now());
    store.setIdleSince(ID, null);
  };
  const marks = (kind: string) => store.listEvents().filter((e) => e.kind === kind);
  const reasons = () => marks("session.idle").map((e) => e.data.reason);
  return { store, at, idle, active, marks, reasons };
}

test("no gate event for the card gives reason message", () => {
  const t = setup();
  t.idle();
  expect(t.reasons()).toEqual(["message"]);
  expect(t.marks("session.idle")[0]?.data).toEqual({ session: ID, reason: "message" });
});

test("the newest verify or review call of the card sets the reason", () => {
  const t = setup();
  t.at(2_000, "verify.attempt");
  t.idle();
  t.active(9_100);
  t.at(9_200, "verify.attempt");
  t.at(9_300, "review.call");
  t.idle(9_400);
  t.active(9_500);
  t.at(9_600, "review.call");
  t.at(9_700, "verify.attempt");
  t.idle(9_800);
  expect(t.reasons()).toEqual(["gate", "review", "gate"]);
});

test("events of another card are ignored", () => {
  const t = setup();
  t.at(2_000, "verify.attempt");
  t.at(3_000, "review.call", "B-2");
  t.idle();
  expect(t.reasons()).toEqual(["gate"]);
  const u = setup();
  u.at(3_000, "review.call", "B-2");
  u.at(3_100, "verify.attempt", "B-2");
  u.idle();
  expect(u.reasons()).toEqual(["message"]);
});

test("a gate event from before the last session.active is not counted", () => {
  const t = setup();
  t.at(2_000, "verify.attempt");
  t.idle(3_000);
  t.active(4_000);
  t.idle(5_000);
  expect(t.reasons()).toEqual(["gate", "message"]);
});

test("with no session.active, events before the session start are ignored", () => {
  const before = setup({ started_at: 5_000 });
  before.at(2_000, "verify.attempt");
  before.idle();
  expect(before.reasons()).toEqual(["message"]);
  const after = setup({ started_at: 5_000 });
  after.at(2_000, "verify.attempt");
  after.at(6_000, "verify.attempt");
  after.idle();
  expect(after.reasons()).toEqual(["gate"]);
});

test("a session with no card logs message; a repeat idle logs nothing", () => {
  const t = setup({ card_id: null, name: "tl:p", role: "tl" });
  t.at(2_000, "verify.attempt");
  t.idle();
  t.idle(9_500);
  expect(t.reasons()).toEqual(["message"]);
});

test("session.active data is exactly the session", () => {
  const t = setup();
  t.idle();
  t.active(9_100);
  expect(t.marks("session.active")[0]?.data).toEqual({ session: ID });
});

test("the historical migrations and the fresh schema match their fingerprints", () => {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  expect(MIGRATIONS.length).toBe(MIGRATION_COUNT + 84);
  expect(hash(JSON.stringify(MIGRATIONS.slice(0, MIGRATION_COUNT)))).toBe(MIGRATIONS_HASH);
  const path = join(tempDir(), "d.db");
  const res = Store.open(path, new FakeClock(1));
  if (!res.ok) throw new Error(res.error.kind);
  res.value.close();
  const db = new Database(path);
  const cols = db
    .query(
      `SELECT m.name AS t, p.name AS c, p.type AS ty, p."notnull" AS nn, p.pk AS pk
       FROM sqlite_master m, pragma_table_info(m.name) p
       WHERE m.type = 'table' AND m.name NOT IN ('unanswered_ask_alerts', 'spec_decision_cursor', 'spec_decision_lookup', 'pmv_waits', 'repair_backoff', 'ci_reads', 'session_progress', 'spec_evidence_attempts', 'lead_policy_snapshots', 'card_ports', 'gap_resources', 'gaps', 'gap_changes', 'blockers', 'card_failures', 'pass_seq', 'card_spec_rounds', 'card_criteria', 'tick_card_cache', 'tick_card_sync', 'tick_closed_cards', 'tick_step_holds', 'base_red', 'base_check', 'card_state', 'state_log', 'design_snapshots', 'landing_state', 'task', 'card_stage', 'card_tracker', 'purview') AND p.name NOT IN ('launch_runner','launch_provider','native_session_id','native_start_hash','repo_key', 'clone_root', 'retained', 'extra_tools', 'launch_model', 'busy_at', 'review_from', 'tool', 'cli_version', 'timed_version', 'review_tool', 'review_model', 'review_model_version', 'review_input_tokens', 'review_output_tokens', 'carried_from_id', 'urgency', 'message_kind', 'message_class', 'quiet', 'wait_reason', 'wait_started_at', 'wait_minutes', 'wait_total_reason', 'wait_total_minutes', 'wait_until', 'conversation_id', 'pending', 'ev_key', 'criteria_error', 'design_sha256', 'design_updated_at') AND NOT (m.name = 'messages' AND p.name IN ('ask_kind', 'default_text', 'deadline_at', 'applied_at', 'idempotency_key', 'owner', 'lease_owner', 'lease_until', 'attempts')) AND NOT (m.name = 'sessions' AND p.name IN ('state', 'substate', 'seq')) ORDER BY m.name, p.cid`,
    )
    .all();
  expect(
    db
      .query(
        `SELECT name, type, "notnull" AS nn, pk FROM pragma_table_info('lead_policy_snapshots') ORDER BY cid`,
      )
      .all(),
  ).toEqual([
    { name: "lane", type: "TEXT", nn: 1, pk: 1 },
    { name: "card_id", type: "TEXT", nn: 1, pk: 2 },
    { name: "policy", type: "TEXT", nn: 0, pk: 0 },
  ]);
  const repoColumns = db
    .query(
      "SELECT name FROM pragma_table_info('sessions') WHERE name IN ('repo_key', 'clone_root') ORDER BY name",
    )
    .all();
  expect(repoColumns).toEqual([{ name: "clone_root" }, { name: "repo_key" }]);
  const choiceColumns = db
    .query(
      "SELECT name, type FROM pragma_table_info('sessions') WHERE name IN ('extra_tools', 'launch_model', 'launch_runner', 'launch_provider', 'native_session_id', 'native_start_hash') ORDER BY name",
    )
    .all();
  expect(choiceColumns).toEqual([
    { name: "extra_tools", type: "TEXT" },
    { name: "launch_model", type: "TEXT" },
    { name: "launch_provider", type: "TEXT" },
    { name: "launch_runner", type: "TEXT" },
    { name: "native_session_id", type: "TEXT" },
    { name: "native_start_hash", type: "TEXT" },
  ]);
  const busyColumn = db
    .query(
      `SELECT name, type, "notnull" AS nn FROM pragma_table_info('audit_stalls') WHERE name = 'busy_at'`,
    )
    .all();
  expect(busyColumn).toEqual([{ name: "busy_at", type: "INTEGER", nn: 0 }]);
  const retainedColumns = db
    .query(
      "SELECT name FROM pragma_table_info('worktrees') WHERE name IN ('clone_root', 'retained') ORDER BY name",
    )
    .all();
  expect(retainedColumns).toEqual([{ name: "clone_root" }, { name: "retained" }]);
  const alertColumns = db.query("PRAGMA table_info(unanswered_ask_alerts)").all();
  expect(alertColumns.map((column) => JSON.stringify(column))).toHaveLength(2);
  expect(JSON.stringify(alertColumns)).toContain('"name":"ask_id"');
  expect(JSON.stringify(alertColumns)).toContain('"name":"sent_at"');
  const evidenceColumns = db
    .query("SELECT name FROM pragma_table_info('spec_evidence_attempts') ORDER BY cid")
    .values();
  expect(evidenceColumns).toEqual([
    ["id"],
    ["card"],
    ["project"],
    ["environment"],
    ["binding"],
    ["draft_sha256"],
    ["review_round"],
  ]);
  db.close();
  expect(hash(JSON.stringify(cols))).toBe(SCHEMA_HASH);
});

const MIGRATION_COUNT = 67;
const MIGRATIONS_HASH = "76a5847ac6f8d7b683704f1485044afb6ba9746b0602d8e97dbbd7cb77a4772d";
const SCHEMA_HASH = "22c5bea06e6a7cf4fc13c79f971af07de971ec0591344b55d29b490e842e6c8d";
