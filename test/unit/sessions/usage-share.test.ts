import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, refreshSessions } from "../../../src/sessions/lifecycle.ts";
import type { Reading } from "../../../src/sessions/machine-reach.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SEC = 1000;
const NONE: Reading["source"] = "none";
const reading = (stopped: boolean): Reading["state"] => (stopped ? "stopped" : "running");

/** A runner whose usage read ends `takes` ms later on the fake clock, by a timer. */
class SlowUsage extends StubRunner {
  reads: string[] = [];
  ended: string[] = [];
  clock: FakeClock;
  takes: number;
  fails: boolean;
  constructor(clock: FakeClock, takes: number, fails = false) {
    super();
    this.clock = clock;
    this.takes = takes;
    this.fails = fails;
  }
  bucketTakes = 0;
  override async buckets(s?: SessionRef) {
    if (this.bucketTakes > 0)
      await new Promise<void>((resolve) => this.clock.timer(this.bucketTakes, resolve));
    return super.buckets(s);
  }
  override async usage(s?: { sessionId: string }) {
    const id = s?.sessionId ?? "?";
    this.reads.push(id);
    await new Promise<void>((resolve) => this.clock.timer(this.takes, resolve));
    this.ended.push(id);
    return this.fails
      ? err<SessionError>({ kind: "usage-failed", detail: "no ssh" })
      : ok({ input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 2 });
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

/** Moves the fake clock in 10 s steps (or `step`) until `pending` ends; a call that never ends fails the test. */
async function drive(clock: FakeClock, pending: Promise<unknown>, step = 10 * SEC): Promise<void> {
  let ended = false;
  void pending.then(() => {
    ended = true;
  });
  for (let i = 0; i < 12 && !ended; i++) {
    await flush();
    clock.advance(step);
  }
  await flush();
  expect(ended).toBe(true);
}

function world(opts: {
  share?: number;
  runners: Record<string, SlowUsage>;
  stopped?: string[];
  gone: [string, string][];
}) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: string, machine: string, status: "gone" | "running") =>
    store.insertSession({
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine,
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status,
      started_at: clock.now() - 1000,
    });
  for (const [id, machine] of opts.gone) add(id, machine, "gone");
  for (const m of opts.stopped ?? []) add(`live-${m}`, m, "running");
  const hq = opts.runners.hq ?? new SlowUsage(clock, 0);
  const deps: LifecycleDeps = {
    store,
    runner: hq,
    runnerFor: (m) => opts.runners[m] ?? hq,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    recoverSessions: false,
    reach: {
      begin: () => ({
        read: async (m: string) => ({
          state: reading((opts.stopped ?? []).includes(m)),
          ip: null,
          source: NONE,
        }),
      }),
    },
    ...(opts.share === undefined ? {} : { usageShareMs: opts.share }),
  };
  return { store, clock, deps };
}

describe("final-usage reads share one time budget", () => {
  test("a machine that failed earlier in the pass gets no usage read", async () => {
    const far = new SlowUsage(new FakeClock(0), 0);
    const w = world({ share: 30 * SEC, runners: { far }, stopped: ["far"], gone: [["g1", "far"]] });
    far.clock = w.clock;
    const pending = refreshSessions(w.deps);
    await drive(w.clock, pending);
    const res = await pending;
    expect(res.ok).toBe(true);
    expect(far.reads).toEqual([]);
    expect(w.store.getSession("g1")?.final_usage_at).toBeNull();
  });

  test("a machine whose first usage read fails gets no second one", async () => {
    const clock = new FakeClock(1_000_000);
    const far = new SlowUsage(clock, 0, true);
    const w = world({
      share: 30 * SEC,
      runners: { far },
      gone: [
        ["g1", "far"],
        ["g2", "far"],
      ],
    });
    far.clock = w.clock;
    const pending = refreshSessions(w.deps);
    await drive(w.clock, pending);
    expect(far.reads).toHaveLength(1);
  });

  test("reads run only while the share lasts; the late one is abandoned at the share", async () => {
    const slow = new SlowUsage(new FakeClock(0), 4 * SEC);
    const w = world({
      share: 7 * SEC,
      runners: { hq: slow },
      gone: [
        ["g1", "hq"],
        ["g2", "hq"],
        ["g3", "hq"],
      ],
    });
    slow.clock = w.clock;
    const start = w.clock.now();
    let finished = false;
    const pending = refreshSessions(w.deps).then((r) => {
      finished = true;
      return r;
    });
    await flush();
    expect(slow.reads).toEqual(["g1"]);
    w.clock.advance(4 * SEC);
    await flush();
    expect(slow.reads).toEqual(["g1", "g2"]);
    expect(finished).toBe(false);
    // The share ends 3 s into the second read, which would need 1 s more.
    w.clock.advance(3 * SEC);
    await flush();
    expect(finished).toBe(true);
    await pending;
    expect(w.clock.now() - start).toBe(7 * SEC);
    expect(slow.ended).toEqual(["g1"]);
    expect(slow.reads).toEqual(["g1", "g2"]);
    expect(w.store.getSession("g1")?.final_usage_at).not.toBeNull();
    expect(w.store.getSession("g2")?.final_usage_at).toBeNull();
    expect(w.store.getSession("g3")?.final_usage_at).toBeNull();
    // The abandoned read ends late and still writes nothing.
    w.clock.advance(20 * SEC);
    await flush();
    expect(w.store.getSession("g2")?.output_tokens).toBeNull();
    expect(w.store.getSession("g2")?.final_usage_at).toBeNull();
  });

  test("a skipped row is read by the next pass", async () => {
    const slow = new SlowUsage(new FakeClock(0), 4 * SEC);
    const w = world({
      share: 7 * SEC,
      runners: { hq: slow },
      gone: [
        ["g1", "hq"],
        ["g2", "hq"],
        ["g3", "hq"],
      ],
    });
    slow.clock = w.clock;
    const first = refreshSessions(w.deps);
    await flush();
    w.clock.advance(4 * SEC);
    await flush();
    w.clock.advance(3 * SEC);
    await drive(w.clock, first);
    slow.reads = [];
    const second = refreshSessions(w.deps);
    await flush();
    expect(slow.reads[0]).toBe("g2");
    await drive(w.clock, second, SEC);
    expect(w.store.getSession("g2")?.final_usage_at).not.toBeNull();
  });

  test("without a share every gone row is read, but a stopped machine gets no read", async () => {
    const slow = new SlowUsage(new FakeClock(0), 4 * SEC);
    const far = new SlowUsage(new FakeClock(0), 0);
    const w = world({
      runners: { hq: slow, far },
      stopped: ["far"],
      gone: [
        ["g1", "hq"],
        ["g2", "hq"],
        ["g3", "far"],
      ],
    });
    slow.clock = w.clock;
    far.clock = w.clock;
    const pending = refreshSessions(w.deps);
    await drive(w.clock, pending, SEC);
    expect(slow.reads).toEqual(["g1", "g2"]);
    expect(far.reads).toEqual([]);
    expect(w.store.getSession("g2")?.final_usage_at).not.toBeNull();
  });

  test("usage 3 s then buckets 3 s: the read is cut at 5 s, the row stays unchanged and the next pass reads it", async () => {
    const slow = new SlowUsage(new FakeClock(0), 3 * SEC);
    slow.bucketTakes = 3 * SEC;
    const w = world({ share: 30 * SEC, runners: { hq: slow }, gone: [["g1", "hq"]] });
    slow.clock = w.clock;
    const first = refreshSessions(w.deps);
    await drive(w.clock, first);
    // The usage answer came before the share ended, but nothing may be written yet.
    expect(w.store.getSession("g1")?.output_tokens).toBeNull();
    expect(w.store.getSession("g1")?.final_usage_at).toBeNull();
    slow.bucketTakes = 0;
    slow.takes = 0;
    slow.reads = [];
    const second = refreshSessions(w.deps);
    await drive(w.clock, second, SEC);
    expect(slow.reads).toEqual(["g1"]);
    expect(w.store.getSession("g1")?.final_usage_at).not.toBeNull();
  });
});
