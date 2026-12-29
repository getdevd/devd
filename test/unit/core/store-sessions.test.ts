import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import {
  type CardRow,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type NewSession,
  type SessionRow,
  Store,
} from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function openOrThrow(path: string): Store {
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function session(over: Partial<NewSession> = {}): NewSession {
  return {
    session_id: "11111111-1111-4111-8111-111111111111",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "devd-session-1",
    cwd: "/w/A-1",
    status: "running",
    started_at: 7_000,
    ...over,
  };
}

const card = (over: Partial<CardRow> = {}): CardRow => ({
  card_id: CardId.parse("A-1"),
  repo: "example-handle2/one",
  card_class: null,
  spawn_time: 1_000,
  merge_time: null,
  wall_time_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
  ...over,
});

describe("sessions table", () => {
  test("migration 6 adds the sessions table", () => {
    expect(MIGRATIONS.find((m) => m.version === 6)?.sql).toContain("CREATE TABLE sessions");
  });

  test("a running session survives a reopen and is found by id and in the running list", () => {
    const path = join(tempDir(), "devd.db");
    const first = openOrThrow(path);
    first.insertSession(session());
    first.close();
    const store = openOrThrow(path);
    expect(store.getSession("11111111-1111-4111-8111-111111111111")).toEqual({
      ...session(),
      ...UNMEASURED,
    });
    expect(store.runningSessions()).toEqual([{ ...session(), ...UNMEASURED }]);
    expect(store.getSession("nope")).toBeNull();
    store.close();
  });

  test("newest session lookups match the existing full-list order, including ties", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    try {
      store.insertSession(
        session({ session_id: "old", status: "gone", started_at: 7_000, project: "first" }),
      );
      store.insertSession(session({ session_id: "new", started_at: 7_000, project: "second" }));
      expect(store.newestSessionNamed("eng:A-1")?.session_id).toBe("new");
      expect(store.newestEngineerSession("A-1")?.project).toBe("second");
      expect(store.newestSessionNamed("missing")).toBeNull();
      expect(store.newestEngineerSession("missing")).toBeNull();
    } finally {
      store.close();
    }
  });

  test("the store refuses a second running session with the same name", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.insertSession(session());
    expect(() => store.insertSession(session({ session_id: "other" }))).toThrow();
    expect(store.runningSessions()).toHaveLength(1);
    store.close();
  });

  test("insertCardIfMissing adds a new card and leaves an existing row unchanged", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    expect(store.insertCardIfMissing(card())).toBe(true);
    expect(store.insertCardIfMissing(card({ spawn_time: 9_000, repo: "other/repo" }))).toBe(false);
    expect(store.listCards()).toEqual([card()]);
    store.close();
  });
});

const USAGE = {
  input_tokens: 10,
  cache_read_tokens: 200,
  cache_creation_tokens: 30,
  output_tokens: 4,
};

const RUNNING: SessionRow["state"] = "running";
const ACTIVE: SessionRow["substate"] = "active";

const UNMEASURED = {
  state: RUNNING,
  substate: ACTIVE,
  seq: 1,
  resumed_at: null,
  final_usage_at: null,
  exit_reason: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
  blocks_in_row: 0,
  idle_since: null,
  auto_resumes: 0,
  nudges_in_attempt: 0,
  stopping_since: null,
  stop_actor: null,
  stop_reason: null,
  wait_reason: null,
  wait_started_at: null,
  wait_minutes: null,
  wait_total_reason: null,
  wait_total_minutes: null,
  wait_until: null,
  unreachable_error: null,
  power_state: null,
  last_activity_at: null,
  liveness: null,
  unreachable_since: null,
  unreachable_from: null,
};

describe("session exits, resumes and usage", () => {
  test("migration 8 keeps every existing session row, as running and not yet measured", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA synchronous = OFF");
    for (const m of MIGRATIONS.filter((m) => m.version <= 7)) db.run(m.sql);
    db.run("PRAGMA user_version = 7");
    const old = session();
    db.query(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at)
       VALUES ($session_id, $name, $role, $card_id, $project, $machine, $runtime, $handle,
        $cwd, $status, $started_at)`,
    ).run(old);
    db.query(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at)
       VALUES ('em-id', 'em', 'em', NULL, NULL, 'hq', 'claude', 'u2', '/w', 'running', 8000)`,
    ).run();
    db.close();
    const store = openOrThrow(path);
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(store.listSessions()).toEqual([
      { ...old, ...UNMEASURED },
      {
        ...session({ session_id: "em-id", name: "em", role: "em", card_id: null }),
        handle: "u2",
        cwd: "/w",
        started_at: 8_000,
        ...UNMEASURED,
      },
    ]);
    store.close();
  });

  test("an exit is recorded once, with its reason or none, and logged as an event", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.insertSession(session());
    store.insertSession(session({ session_id: "s2", name: "em", role: "em", card_id: null }));
    expect(store.recordSessionExit("11111111-1111-4111-8111-111111111111", "stop")).toBe(true);
    expect(store.recordSessionExit("s2", null)).toBe(true);
    // A second exit of a gone session changes nothing.
    expect(store.recordSessionExit("s2", "wall-time")).toBe(false);
    expect(store.getSession("11111111-1111-4111-8111-111111111111")).toMatchObject({
      status: "gone",
      exit_reason: "stop",
    });
    expect(store.getSession("s2")).toMatchObject({ status: "gone", exit_reason: null });
    expect(store.runningSessions()).toEqual([]);
    expect(
      store
        .listEvents()
        .filter((e) => e.kind === "session.exit")
        .map((e) => [e.kind, e.data]),
    ).toEqual([
      [
        "session.exit",
        {
          session: "11111111-1111-4111-8111-111111111111",
          name: "eng:A-1",
          card: "A-1",
          reason: "stop",
        },
      ],
      ["session.exit", { session: "s2", name: "em", card: null, reason: null, path: "ended" }],
    ]);
    store.close();
  });

  test("a resume makes a gone session running again, stamps resumed_at and clears the reason", () => {
    const clock = new FakeClock(5_000);
    const res = Store.open(join(tempDir(), "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    const store = res.value;
    store.insertSession(session());
    const id = "11111111-1111-4111-8111-111111111111";
    // A running session is not resumed.
    expect(store.markSessionResumed(id)).toBe(false);
    expect(store.getSession(id)?.resumed_at).toBeNull();
    store.recordSessionExit(id, "stop");
    clock.advance(1_000);
    expect(store.markSessionResumed(id)).toBe(true);
    expect(store.getSession(id)).toMatchObject({
      status: "running",
      exit_reason: null,
      resumed_at: 6_000,
    });
    expect(store.runningSessions().map((r) => r.session_id)).toEqual([id]);
    expect(store.listEvents().at(-1)).toMatchObject({
      kind: "session.resume",
      data: { session: id },
    });
    store.close();
  });

  test("the schema refuses an exit reason on a session that is not gone, and an unknown state", () => {
    const path = join(tempDir(), "devd.db");
    const store = openOrThrow(path);
    store.insertSession(session());
    store.close();
    const db = new Database(path, { strict: true });
    expect(() => db.run("UPDATE sessions SET exit_reason = 'stop'")).toThrow();
    expect(() => db.run("UPDATE sessions SET status = 'stopped'")).toThrow();
    expect(() => db.run("UPDATE sessions SET status = 'gone', exit_reason = 'crash'")).toThrow();
    db.run("UPDATE sessions SET status = 'waiting-in-hook'");
    db.close();
    const again = openOrThrow(path);
    // A session waiting in a hook still holds its slot.
    expect(again.runningSessions().map((r) => r.status)).toEqual(["waiting-in-hook"]);
    again.close();
  });

  test("an Engineer's usage is added to its card once, also when it is measured again after it grew", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.insertCardIfMissing(card({ input_tokens: 1, output_tokens: null }));
    store.insertSession(session());
    const id = "11111111-1111-4111-8111-111111111111";
    store.recordSessionUsage(id, USAGE);
    store.recordSessionUsage(id, USAGE);
    expect(store.getCard(CardId.parse("A-1"))).toMatchObject({
      input_tokens: 11,
      cache_read_tokens: 200,
      cache_creation_tokens: 30,
      output_tokens: 4,
    });
    store.recordSessionUsage(id, { ...USAGE, input_tokens: 15, output_tokens: 9 });
    expect(store.getCard(CardId.parse("A-1"))).toMatchObject({
      input_tokens: 16,
      cache_read_tokens: 200,
      cache_creation_tokens: 30,
      output_tokens: 9,
    });
    expect(store.getSession(id)).toMatchObject({ ...USAGE, input_tokens: 15, output_tokens: 9 });
    store.close();
  });

  test("TL and EM usage stays on the session row and changes no card", () => {
    const store = openOrThrow(join(tempDir(), "devd.db"));
    store.insertCardIfMissing(card());
    // Even a TL row that names a card adds nothing to it.
    store.insertSession(
      session({ session_id: "tl", name: "tl:p1", role: "tl", card_id: "A-1", project: "p1" }),
    );
    store.insertSession(session({ session_id: "em", name: "em", role: "em", card_id: null }));
    store.recordSessionUsage("tl", USAGE);
    store.recordSessionUsage("em", { ...USAGE, output_tokens: 7 });
    expect(store.getSession("tl")).toMatchObject(USAGE);
    expect(store.getSession("em")).toMatchObject({ ...USAGE, output_tokens: 7 });
    expect(store.listCards()).toEqual([card()]);
    store.close();
  });
});
