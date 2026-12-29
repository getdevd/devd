/** Usage segments through launch, resume and the transcript reader. */
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { exit, type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type {
  SegmentReader,
  SessionError,
  SessionRef,
  SessionRunner,
} from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded in the file, not imported, so a base without the module fails by assertion.
const segments = await import("../../../src/sessions/claude/segments.ts").catch(() => null);

const ID = "00000000-0000-4000-8000-0000000000e1";
const T0 = 1_800_000_000_000;

/** A runner that reads its messages from a transcript file, as the Claude runner does. */
class FileRunner implements SessionRunner, SegmentReader {
  model = "A";
  readFails = false;
  reads = 0;
  startupMs = 0;
  readonly transcript: string;
  readonly clock: FakeClock;
  constructor(transcript: string, clock: FakeClock) {
    this.transcript = transcript;
    this.clock = clock;
  }
  segmentSettings() {
    return { model: this.model, effort: "high" };
  }
  async messages(_s: SessionRef) {
    this.reads++;
    if (this.readFails) return err<SessionError>({ kind: "usage-failed", detail: "unreadable" });
    const text = readFileSync(this.transcript, "utf8");
    return ok(segments?.timedMessages([{ path: this.transcript, text }]) ?? []);
  }
  async resume(): Promise<Result<void, SessionError>> {
    this.clock.advance(this.startupMs);
    return ok(undefined);
  }
  usage = async () => ok(null);
  buckets = async () => ok(null);
  pane = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  activity = this.pane;
  start = this.pane;
  stop = this.pane;
  status = this.pane;
  idle = this.pane;
  machineSessions = this.pane;
  outsideWork = this.pane;
  detach = this.pane;
  once = this.pane;
  sendKeys = this.pane;
}

const iso = (ms: number) => new Date(ms).toISOString();
const line = (id: string, model: string, ms: number, n: number) =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: iso(ms),
    message: {
      id,
      model,
      usage: {
        input_tokens: n,
        cache_read_input_tokens: 2 * n,
        cache_creation_input_tokens: 3 * n,
        output_tokens: 4 * n,
      },
    },
  })}\n`;

function world() {
  const dir = tempDir();
  const dbPath = join(dir, "d.db");
  const cwd = join(dir, "wt");
  mkdirSync(cwd);
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const clock = new FakeClock(T0);
  const open = () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error("store");
    const runner = new FileRunner(transcript, clock);
    const deps: LifecycleDeps = {
      store: opened.value,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ({ ok: true, value: undefined }),
    };
    return { store: opened.value, runner, deps };
  };
  const first = open();
  expect(segments?.timedMessages).toBeDefined();
  expect(typeof first.store.listSegments).toBe("function");
  first.store.insertSession(
    {
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd,
      status: "running",
      started_at: T0,
    },
    { ...first.runner.segmentSettings(), at: T0 },
  );
  return { open, first, clock, transcript };
}

const row = (store: Store) => {
  const r = store.getSession(ID);
  if (r === null) throw new Error("no row");
  return r;
};
const sum = (store: Store, segment: number, model: string) => {
  const t = store.segmentTokens(segment).find((x) => x.model === model);
  return t === undefined
    ? null
    : [t.input_tokens, t.cache_read_tokens, t.cache_creation_tokens, t.output_tokens];
};

describe("usage segments through the lifecycle", () => {
  test("a model change on resume splits the tokens, with the startup time in the new segment", async () => {
    const w = world();
    const { store, runner, deps } = w.first;
    // Launch on A: two messages, no usage read yet.
    appendFileSync(w.transcript, line("a1", "A", T0 + 1_000, 1) + line("a2", "A", T0 + 2_000, 10));
    store.recordSessionExit(ID, null);
    expect(runner.reads).toBe(0);
    // The model is set to B; the resume takes 500 ms to start. A B message is written while
    // it starts, and one after.
    runner.model = "B";
    runner.startupMs = 500;
    w.clock.advance(60_000);
    const resumeAt = w.clock.now();
    const res = await resumeSession(
      { session: ID, message: undefined, env: {}, exact: true },
      deps,
    );
    expect(res.ok).toBe(true);
    appendFileSync(
      w.transcript,
      line("b0", "B", resumeAt + 200, 100) + line("b1", "B", resumeAt + 5_000, 1_000),
    );
    // Two reads, with a delay between them.
    await exit(row(store), null, deps);
    w.clock.advance(30_000);
    await exit(row(store), null, deps);
    const [s1, s2] = store.listSegments(ID);
    expect(s1).toMatchObject({ started_at: T0, model: "A", effort: "high", model_mismatch: 0 });
    expect(s2).toMatchObject({ started_at: resumeAt, model: "B", model_mismatch: 0 });
    // Hand count: A = 1 + 10 per unit; B = 100 + 1000 per unit.
    expect(sum(store, s1?.segment_id ?? 0, "A")).toEqual([11, 22, 33, 44]);
    expect(store.segmentTokens(s1?.segment_id ?? 0)).toHaveLength(1);
    expect(sum(store, s2?.segment_id ?? 0, "B")).toEqual([1_100, 2_200, 3_300, 4_400]);
    expect(store.segmentTokens(s2?.segment_id ?? 0)).toHaveLength(1);
  });

  test("appended messages and a restarted reader count each message once", async () => {
    const w = world();
    const one = w.first;
    appendFileSync(w.transcript, line("m1", "A", T0 + 1_000, 1) + line("m1", "A", T0 + 1_000, 1));
    appendFileSync(w.transcript, line("m2", "A", T0 + 2_000, 10));
    await exit(row(one.store), null, one.deps);
    one.store.close();
    appendFileSync(
      w.transcript,
      line("m3", "A", T0 + 3_000, 100) + line("m4", "A", T0 + 4_000, 1_000),
    );
    const two = w.open();
    await exit(row(two.store), null, two.deps);
    await exit(row(two.store), null, two.deps);
    const [s1] = two.store.listSegments(ID);
    expect(sum(two.store, s1?.segment_id ?? 0, "A")).toEqual([1_111, 2_222, 3_333, 4_444]);
  });

  test("a failed segment read leaves the final usage unmarked so the next read retries it", async () => {
    const w = world();
    const { store, runner, deps } = w.first;
    appendFileSync(w.transcript, line("m1", "A", T0 + 1_000, 1));
    runner.readFails = true;
    const warning = await exit(row(store), null, deps);
    expect(warning).toContain("unreadable");
    expect(row(store).final_usage_at).toBeNull();
    runner.readFails = false;
    await exit(row(store), null, deps);
    expect(row(store).final_usage_at).not.toBeNull();
    const [s1] = store.listSegments(ID);
    expect(sum(store, s1?.segment_id ?? 0, "A")).toEqual([1, 2, 3, 4]);
  });
});
