import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { currentCallScope } from "../../../src/core/call-scope.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { resetLogWriteWarning } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { logRecords } from "../../helpers/log-records.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A fake tracker whose `card` never answers; it records each request and its abort signal. */
class HungTracker extends FakeTracker {
  readonly asked: string[] = [];
  readonly signals: AbortSignal[] = [];
  /** Answers every request that waits, once called. */
  open: () => void = () => {};
  constructor() {
    super(STATES);
    this.cardGate = new Promise<void>((resolve) => {
      this.open = resolve;
    });
  }
  override card(...args: Parameters<FakeTracker["card"]>) {
    this.asked.push(args[0]);
    const signal = currentCallScope()?.signal;
    if (signal !== undefined) this.signals.push(signal);
    return super.card(...args);
  }
}

/**
 * Project `reads` has a tracker connection, so each of its gone rows reads its card. Project
 * `tells` has none, so each of its blocked rows is a flag, which is a notice, which is a tell.
 */
/** Options of a world: the config's `log_path`, and a hook that sees the pass's context first. */
type WorldOpts = { readonly logPath?: string; readonly ctx?: (ctx: TickCtx) => void };

function world(rows: { reads: number; tells: number }, opts: WorldOpts = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const logPath = opts.logPath ?? join(home, ".devd", "devd.log");
  const machine = { slots: 4, ssh: { host: "w1", user: "dev", key: "/keys/id" } };
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 }, w1: machine },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { reads: { repo: "/r/a", connection: "c" }, tells: { repo: "/r/b" } },
      ...(opts.logPath === undefined ? {} : { log_path: opts.logPath }),
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const tracker = new HungTracker();
  const { factory } = fakeFactory({ c: tracker });
  const scanRows: Record<string, unknown>[] = [];
  const seed = (project: string, card: string, blocked: boolean) => {
    const id = `00000000-0000-4000-8000-${String(scanRows.length + 1).padStart(12, "0")}`;
    db((s) => {
      s.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project,
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: 1_000,
      });
      s.recordSessionExit(id, null);
      if (blocked) {
        s.appendEvent("review.call", { card });
        s.appendEvent("card.blocked", { session: id, card, reason: "R" });
      }
    });
    scanRows.push({
      project,
      card_id: card,
      machine: "hq",
      attention: blocked ? "blocked" : "gone",
      unread_count: 0,
      exit_reason: null,
      blocked_reason: blocked ? "R" : null,
    });
  };
  db((s) => s.setMachinePower({ machine: "w1", state: "running", changed_at: NOW, idle_polls: 0 }));
  for (let i = 0; i < rows.reads; i++) seed("reads", `R-${i + 1}`, false);
  for (let i = 0; i < rows.tells; i++) seed("tells", `T-${i + 1}`, true);

  const told: { text: string; signal: AbortSignal | undefined; reply: () => void }[] = [];
  const lived: number[] = [];
  const events = (...kinds: string[]) => db((s) => s.eventsOfKind(...kinds));
  const runner = new StubRunner();
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      ...(opts.ctx === undefined ? {} : { ctx: opts.ctx }),
      seams: {
        scan: async (project) => ({
          exitCode: 0,
          stdout: JSON.stringify({ rows: scanRows.filter((r) => r.project === project) }),
          stderr: "",
        }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: {
          live: async () => {
            // The timed calls logged when the worker check ran: 0 means it ran before the first.
            lived.push(logRecords(logPath, "tick_timing").length);
            return ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 4 });
          },
          stopUnit: async () => ok({ result: "stopped", session_id: "x" }),
        },
        tell: (argv) =>
          new Promise((resolve) => {
            told.push({
              text: argv.join(" "),
              signal: currentCallScope()?.signal,
              reply: () => resolve({ exitCode: 0, stdout: "", stderr: "" }),
            });
          }),
      },
    },
  };
  /**
   * One pass on the fake clock. Each time a call starts, the clock moves `perCallMs`; when
   * nothing new starts it moves 1 s. The pass must end within 400 fake seconds.
   */
  async function pass(perCallMs: number) {
    const running = main(["tick"], deps);
    let ended = false;
    void running.then(() => {
      ended = true;
    });
    let seen = 0;
    for (let i = 0; i < 4_000 && !ended; i++) {
      for (let n = 0; n < 50; n++) await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const started = told.length + tracker.asked.length;
      clock.advance(started > seen ? perCallMs : 1_000);
      seen = started;
    }
    expect(ended).toBe(true);
    await running;
  }
  return { tracker, told, lived, events, pass, clock, db, logPath };
}

/** The pass's `tick_timing` records; no `tick.timing` event may exist. */
const timings = (w: ReturnType<typeof world>) => {
  expect(w.events("tick.timing")).toEqual([]);
  return logRecords(w.logPath, "tick_timing").map((r) => ({
    card: r.card,
    kind: r.call,
    ms: r.elapsed_ms,
  }));
};
const errors = (w: ReturnType<typeof world>) =>
  w.events("tick.error").map((e) => String(e.data.error));

describe("devd tick, slow tells and tracker reads", () => {
  test("twenty-eight hung tracker reads: 5 start (the 25 s share ends them), each is aborted at 5 s with one error, the alive check ran first, later stages ran", async () => {
    const w = world({ reads: 28, tells: 0 });
    await w.pass(5_000);
    const started = Array.from({ length: 5 }, (_, i) => `R-${i + 1}`);
    expect(w.tracker.asked).toEqual(started);
    expect(w.tracker.signals.every((s) => s.aborted)).toBe(true);
    const cut = errors(w).filter((e) => e.includes("no answer within 5 s"));
    expect(cut).toHaveLength(5);
    expect(errors(w)).toHaveLength(5);
    expect(timings(w)).toEqual(
      started.map((card) => ({
        card,
        kind: "tracker.card",
        ms: 5_000,
      })),
    );
    // The check of the workers ran before the first timed call, and both projects were passed.
    expect(w.lived).toHaveLength(1);
    expect(w.lived[0]).toBe(0);
    expect(w.events("tick.run")).toHaveLength(2);
    expect(errors(w).some((e) => e.includes("the pass budget"))).toBe(false);
    expect(w.clock.now() - NOW).toBeLessThanOrEqual(150_000);
  });

  test("ten hung tells: 5 start (the 25 s share), each is aborted at 5 s, a late reply is dropped, the alive check ran first", async () => {
    const w = world({ reads: 0, tells: 10 });
    await w.pass(5_000);
    expect(w.told).toHaveLength(5);
    expect(w.told.every((t) => t.signal?.aborted === true)).toBe(true);
    expect(errors(w).filter((e) => e.includes("no answer within 5 s"))).toHaveLength(5);
    const timed = timings(w);
    expect(timed).toHaveLength(5);
    expect(timed.every((t) => t.kind === "tell" && t.ms === 5_000)).toBe(true);
    expect(timed.map((t) => t.card)).toEqual(w.told.map((t) => /T-\d+/.exec(t.text)?.[0] ?? ""));
    expect(w.lived).toHaveLength(1);
    expect(w.lived[0]).toBe(0);
    expect(w.events("tick.run")).toHaveLength(2);
    // A late reply changes nothing.
    const before = w.db((s) => s.listEvents().length);
    const logged = timings(w).length;
    for (const t of w.told) t.reply();
    for (let n = 0; n < 100; n++) await Promise.resolve();
    expect(w.db((s) => s.listEvents().length)).toBe(before);
    expect(timings(w)).toHaveLength(logged);
  });

  test("a late tracker answer is dropped and the cancelled card is read once", async () => {
    const w = world({ reads: 3, tells: 0 });
    await w.pass(5_000);
    expect(w.tracker.asked).toEqual(["R-1", "R-2", "R-3"]);
    expect(w.tracker.signals.every((s) => s.aborted)).toBe(true);
    expect(errors(w).filter((e) => e.includes("no answer within 5 s"))).toHaveLength(3);
    const before = w.db((s) => s.listEvents().length);
    const logged = timings(w).length;
    w.tracker.put("R-1", "Done");
    w.tracker.open();
    for (let n = 0; n < 100; n++) await Promise.resolve();
    expect(w.db((s) => s.listEvents().length)).toBe(before);
    expect(timings(w)).toHaveLength(logged);
  });

  test("calls that run 8 s past their cap: the two stages use at most 25 s, fewer than 12 calls start, the rest of the pass still runs", async () => {
    const w = world({ reads: 8, tells: 8 });
    await w.pass(13_000);
    const started = w.told.length + w.tracker.asked.length;
    expect(started).toBeLessThan(12);
    expect(started).toBeGreaterThan(0);
    const used = timings(w).reduce((sum, t) => sum + Number(t.ms), 0);
    expect(used).toBeLessThanOrEqual(25_000);
    expect(w.lived).toHaveLength(1);
    expect(w.events("tick.run")).toHaveLength(2);
    expect(w.clock.now() - NOW).toBeLessThanOrEqual(150_000);
  });
});

describe("devd tick, call timings in the log", () => {
  test("two timed reads log two tick_timing records with the pass's beat id; a call before the beat logs null; no event", async () => {
    const w = world(
      { reads: 2, tells: 0 },
      { ctx: (ctx) => ctx.calls?.onTiming?.({ card: "EARLY", call: "tell", ms: 7 }) },
    );
    await w.pass(5_000);
    const beats = w.events("tick.beat");
    expect(beats).toHaveLength(1);
    const beat = beats[0]?.id;
    expect(w.events("tick.timing")).toEqual([]);
    const records = logRecords(w.logPath, "tick_timing").map(({ at: _at, ...r }) => r);
    expect(records).toEqual([
      { kind: "tick_timing", beat: null, card: "EARLY", call: "tell", elapsed_ms: 7 },
      { kind: "tick_timing", beat, card: "R-1", call: "tracker.card", elapsed_ms: 5_000 },
      { kind: "tick_timing", beat, card: "R-2", call: "tracker.card", elapsed_ms: 5_000 },
    ]);
  });

  test("an unwritable log: the pass with a timed call ends as usual and warns once on stderr", async () => {
    const blocker = join(tempDir(), "a-file");
    writeFileSync(blocker, "not a directory");
    const w = world({ reads: 1, tells: 0 }, { logPath: join(blocker, "devd.log") });
    const warned: string[] = [];
    resetLogWriteWarning((text) => warned.push(text));
    try {
      await w.pass(5_000);
    } finally {
      resetLogWriteWarning();
    }
    expect(w.tracker.asked).toEqual(["R-1"]);
    expect(w.events("tick.run")).toHaveLength(2);
    expect(w.events("tick.beat")).toHaveLength(1);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("could not write the log");
  });
});
