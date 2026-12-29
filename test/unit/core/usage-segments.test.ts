import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "11111111-1111-4111-8111-111111111111";

function open(clock = new FakeClock(5_000)): { store: Store; clock: FakeClock } {
  const res = Store.open(join(tempDir(), "devd.db"), clock);
  if (!res.ok) throw new Error(res.error.kind);
  expect(typeof res.value.recordSegmentMessages).toBe("function");
  return { store: res.value, clock };
}

const row: NewSession = {
  session_id: SID,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "proj",
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: "/w",
  status: "running",
  started_at: 1_000,
};

const u = (n: number) => ({
  input_tokens: n,
  cache_read_tokens: n,
  cache_creation_tokens: n,
  output_tokens: n,
});
const msg = (id: string, model: string | null, at: number, n: number) => ({
  id,
  model,
  at,
  usage: u(n),
});

function resumed(store: Store, clock: FakeClock, at: number, model: string) {
  store.recordSessionExit(SID, "stop");
  clock.advance(at - clock.now());
  expect(store.markSessionResumed(SID, { model, effort: "high", devd_version: "9.9.9" })).toBe(
    true,
  );
}

const tokens = (store: Store, segmentId: number, model: string) =>
  store.segmentTokens(segmentId).find((t) => t.model === model);

describe("usage segments", () => {
  test("tokens go to the segment of their time, with the message's model", () => {
    const { store, clock } = open();
    store.insertSession(row, { model: "A", effort: "low", devd_version: "1.0.0" });
    resumed(store, clock, 2_000, "B");
    const [s1, s2] = store.listSegments(SID);
    expect(s1).toBeDefined();
    expect(s2).toBeDefined();
    store.recordSegmentMessages(SID, [msg("m1", "A", 1_500, 1), msg("m2", "B", 2_500, 2)]);
    store.recordSegmentMessages(SID, [msg("m1", "A", 1_500, 1), msg("m2", "B", 2_500, 2)]);
    expect(tokens(store, s1?.segment_id ?? 0, "A")).toEqual({ model: "A", ...u(1) });
    expect(store.segmentTokens(s1?.segment_id ?? 0)).toHaveLength(1);
    expect(tokens(store, s2?.segment_id ?? 0, "B")).toEqual({ model: "B", ...u(2) });
    expect(store.segmentTokens(s2?.segment_id ?? 0)).toHaveLength(1);
    expect(store.listSegments(SID).map((s) => s.model_mismatch)).toEqual([0, 0]);
  });

  test("the segment boundary is half-open at millisecond precision", () => {
    const { store, clock } = open();
    store.insertSession(row, { model: "A" });
    resumed(store, clock, 2_000, "A");
    store.recordSegmentMessages(SID, [msg("before", "A", 1_999, 1), msg("at", "A", 2_000, 10)]);
    const [s1, s2] = store.listSegments(SID);
    expect(tokens(store, s1?.segment_id ?? 0, "A")?.input_tokens).toBe(1);
    expect(tokens(store, s2?.segment_id ?? 0, "A")?.input_tokens).toBe(10);
  });

  test("a message of another model is counted under its own model and flagged", () => {
    const { store } = open();
    store.insertSession(row, { model: "A" });
    store.recordSegmentMessages(SID, [
      msg("a1", "A", 1_100, 1),
      msg("a2", "A", 1_200, 2),
      msg("x", "C", 1_300, 4),
    ]);
    const [s1] = store.listSegments(SID);
    expect(s1?.model_mismatch).toBe(1);
    expect(tokens(store, s1?.segment_id ?? 0, "A")?.output_tokens).toBe(3);
    expect(tokens(store, s1?.segment_id ?? 0, "C")?.output_tokens).toBe(4);
  });

  test("each launch and resume writes one full segment row, even with no tokens", () => {
    const { store, clock } = open();
    store.insertSession(row, { model: "A", effort: "low", devd_version: "1.0.0" });
    resumed(store, clock, 3_000, "A");
    const [s1, s2] = store.listSegments(SID);
    expect(s1).toMatchObject({
      session_id: SID,
      started_at: 1_000,
      role: "engineer",
      card_id: "A-1",
      project: "proj",
      model: "A",
      effort: "low",
      devd_version: "1.0.0",
    });
    expect(s2).toMatchObject({
      started_at: 3_000,
      role: "engineer",
      card_id: "A-1",
      project: "proj",
      model: "A",
      effort: "high",
      devd_version: "9.9.9",
    });
    expect(store.listSegments(SID)).toHaveLength(2);
  });

  test("a session from before the migration has one segment with no model", () => {
    const path = join(tempDir(), "devd.db");
    const db = new Database(path);
    for (const m of MIGRATIONS.filter((x) => x.version <= 43)) {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
    }
    db.query(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
        cwd, status, started_at) VALUES ($session_id, $name, $role, $card_id, $project, $machine,
        $runtime, $handle, $cwd, $status, $started_at)`,
    ).run(Object.fromEntries(Object.entries(row).map(([k, v]) => [`$${k}`, v])));
    db.close();
    const res = Store.open(path, new FakeClock(5_000));
    if (!res.ok) throw new Error(res.error.kind);
    expect(typeof res.value.listSegments).toBe("function");
    expect(res.value.listSegments(SID)).toMatchObject([{ started_at: 1_000, model: null }]);
    expect(MIGRATIONS.at(-1)?.version).toBeGreaterThanOrEqual(44);
  });

  test("appended messages after a reader restart are counted once", () => {
    const path = join(tempDir(), "devd.db");
    const a = Store.open(path, new FakeClock(5_000));
    if (!a.ok) throw new Error(a.error.kind);
    expect(typeof a.value.recordSegmentMessages).toBe("function");
    a.value.insertSession(row, { model: "A" });
    const first = [msg("m1", "A", 1_100, 1), msg("m2", "A", 1_200, 2)];
    expect(a.value.recordSegmentMessages(SID, first)).toBe(2);
    a.value.close();
    const b = Store.open(path, new FakeClock(5_000));
    if (!b.ok) throw new Error(b.error.kind);
    const all = [...first, msg("m3", "A", 1_300, 4), msg("m4", "A", 1_400, 8)];
    expect(b.value.recordSegmentMessages(SID, all)).toBe(2);
    const [s1] = b.value.listSegments(SID);
    expect(tokens(b.value, s1?.segment_id ?? 0, "A")?.input_tokens).toBe(15);
  });

  test("the transcript reader keeps one entry per message id with its time and model", async () => {
    const line = (id: string, ts: string, out: number, model?: string) =>
      JSON.stringify({
        type: "assistant",
        timestamp: ts,
        message: {
          id,
          ...(model === undefined ? {} : { model }),
          usage: { input_tokens: 1, output_tokens: out },
        },
      });
    const text = [
      line("m1", "1970-01-01T00:00:01.500Z", 3, "A"),
      line("m1", "1970-01-01T00:00:01.500Z", 3, "A"),
      line("m2", "1970-01-01T00:00:02.000Z", 5),
      "{torn",
    ].join("\n");
    const mod = await import("../../../src/sessions/claude/segments.ts").catch(() => null);
    expect(mod?.timedMessages).toBeDefined();
    expect(mod?.timedMessages([{ path: "a.jsonl", text }])).toEqual([
      {
        id: "m1",
        model: "A",
        tool: "claude",
        cli_version: null,
        at: 1_500,
        usage: { ...u(0), input_tokens: 1, output_tokens: 3 },
        calls_tool: false,
        background: null,
      },
      {
        id: "m2",
        model: null,
        tool: "claude",
        cli_version: null,
        at: 2_000,
        usage: { ...u(0), input_tokens: 1, output_tokens: 5 },
        calls_tool: false,
        background: null,
      },
    ]);
  });
});
