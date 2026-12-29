/**
 * `devd done` run inside the Engineer's own session reports what the detached
 * `devd done-handoff` call did: it waits for the call's result event.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { type Clock, FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
/** The secret the stored hash of the session is of; the detached call carries it. */
const SECRET = "d4".repeat(32);
const SID = "00000000-0000-4000-8000-000000000001";
const INSIDE = { DEVD_SESSION_ID: SID, DEVD_ROLE: "engineer", DEVD_CARD: "A-1" };

/** A clock whose sleep returns only when the test moves time: the wait is test-driven. */
class StepClock extends FakeClock {
  override sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timer(ms, resolve);
    });
  }
}

/** A clock whose sleep yields real time, then advances: real children make progress meanwhile. */
class PacedClock extends FakeClock {
  override async sleep(ms: number): Promise<void> {
    await nap();
    this.advance(ms);
  }
}

/** Lets queued work (the detached call, its store and file reads) run for a while. */
async function nap(): Promise<void> {
  for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const unexpected = async (): Promise<never> => {
  throw new Error("not used");
};

class Runner implements SessionRunner {
  state: "running" | "stopped" = "running";
  statusError: string | null = null;
  stopError: string | null = null;
  stopGate: Promise<void> | null = null;
  readonly stops: string[] = [];
  onDetach: (argv: readonly string[]) => void = () => {};
  start = unexpected;
  resume = unexpected;
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  once = unexpected;
  status: SessionRunner["status"] = async () =>
    this.statusError === null
      ? ok(this.state)
      : err({ kind: "status-failed", detail: this.statusError });
  stop: SessionRunner["stop"] = async (ref) => {
    this.stops.push(ref.sessionId);
    await this.stopGate;
    if (this.stopError !== null) return err({ kind: "stop-failed", detail: this.stopError });
    this.state = "stopped";
    return ok("stopped");
  };
  detach: SessionRunner["detach"] = async (argv) => {
    this.onDetach(argv);
    return ok(undefined);
  };
}

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const dbPath = join(home, ".devd", "devd.db");
  const parentClock = new FakeClock(5_000);
  const opened = Store.open(dbPath, parentClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const worktree = join(home, "repo", ".devd", "worktrees", "A-1");
  store.upsertCard({
    card_id: CARD,
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: 1_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: worktree,
    status: "running",
    started_at: 1,
  });
  store.setSessionSecretHash(SID, hashSessionSecret(SECRET));
  store.recordWorktree({
    card_id: "A-1",
    machine: "hq",
    path: worktree,
    branch: "devd/A-1",
    created_at: 1,
  });
  const runner = new Runner();
  const git: { fail: string | null; gate: Promise<void> | null; calls: number } = {
    fail: null,
    gate: null,
    calls: 0,
  };
  const gitRunner: GitRunner = async () => {
    git.calls++;
    await git.gate;
    return git.fail === null ? ok({ exitCode: 0, stdout: "", stderr: "" }) : err(git.fail);
  };
  const children: Promise<unknown>[] = [];
  const cli = (clock: Clock, env: Record<string, string>) => {
    const out: string[] = [];
    const errs: string[] = [];
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...env },
      cwd: home,
      out: (t) => void out.push(t),
      err: (t) => void errs.push(t),
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => gitRunner,
      readStdin: async () => "",
    };
    return { deps, out: () => out.join(""), err: () => errs.join("") };
  };
  /** `devd done` as the Engineer runs it; resolves with the code and what it printed. */
  const done = (clock: Clock, argv: readonly string[] = ["done", "--card", "A-1"]) => {
    const c = cli(clock, INSIDE);
    const code = main(argv, c.deps);
    return { code, out: c.out, err: c.err };
  };
  /** `devd done-handoff <id>` outside the session; the clock is real unless given. */
  const handoff = async (id: string, env: Record<string, string> = {}, clock?: Clock) => {
    const c = cli(clock ?? new PacedClock(5_000), { DEVD_SESSION_SECRET: SECRET, ...env });
    return { code: await main(["done-handoff", id], c.deps), out: c.out(), err: c.err() };
  };
  /** The fake detach: the call runs apart, as a separate promise, and detach returns at once. */
  const schedule = () => {
    runner.onDetach = (argv) => {
      children.push(handoff(argv[1] ?? ""));
    };
  };
  const events = (kind: string) => store.eventsOfKind(kind);
  const sessionRow = () => store.getSession(SID);
  return {
    home,
    store,
    runner,
    git,
    children,
    done,
    handoff,
    schedule,
    events,
    sessionRow,
    dbPath,
    setLanding: (merge_time: number | null) =>
      store.upsertCard({
        card_id: CARD,
        repo: "r",
        card_class: null,
        spawn_time: 1,
        merge_time,
        wall_time_ms: null,
        input_tokens: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        output_tokens: null,
      }),
  };
}

type T = ReturnType<typeof setup>;

/** Moves a StepClock in 1000 ms steps with real yields between, for `seconds`. */
async function drive(clock: FakeClock, seconds: number) {
  for (let i = 0; i < seconds; i++) {
    await nap();
    clock.advance(1000);
  }
}

const handoffRow = (t: T) => t.store.latestHandoff("A-1");

describe("devd done reports the handoff outcome", () => {
  test("a refused detached call: exit 1 with the reason, the handoff unused", async () => {
    const t = setup();
    t.runner.onDetach = (argv) => {
      t.setLanding(null);
      t.children.push(t.handoff(argv[1] ?? ""));
    };
    const res = t.done(new PacedClock(5_000));
    expect(await res.code).toBe(1);
    await Promise.all(t.children);
    expect(res.err()).toContain("the handoff did not finish: refused: card A-1 has not landed");
    expect(res.err()).toContain("run devd stop");
    const failed = t.events("done.handoff-failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data.handoff_id).toBe(handoffRow(t)?.handoff_id);
    expect(handoffRow(t)?.used_at).toBeNull();
  });

  test("a finished detached call: exit 0, the existing line, one completed event", async () => {
    const t = setup();
    t.schedule();
    const res = t.done(new PacedClock(5_000));
    expect(await res.code).toBe(0);
    await Promise.all(t.children);
    expect(res.out()).toMatch(/^done A-1: stopping hq\/eng:A-1, then removing /);
    expect(t.sessionRow()).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(t.events("done.handoff-completed")).toHaveLength(1);
    expect(t.events("done.handoff-failed")).toHaveLength(0);
  });

  test.each([
    ["status fails", (t: T) => (t.runner.statusError = "no route"), "no route"],
    ["stop fails", (t: T) => (t.runner.stopError = "would not die"), "would not die"],
    ["the worktree removal fails", (t: T) => (t.git.fail = "git broke"), "git broke"],
  ] satisfies [string, (t: T) => unknown, string][])(
    "a failure after the handoff was consumed: %s",
    async (_name, tweak, text) => {
      const t = setup();
      t.schedule();
      // The parent's own status call must still work: only the detached one fails.
      let calls = 0;
      const status = t.runner.status;
      t.runner.status = async (ref, opts) => (++calls === 1 ? ok("running") : status(ref, opts));
      tweak(t);
      const res = t.done(new PacedClock(5_000));
      expect(await res.code).toBe(1);
      await Promise.all(t.children);
      expect(res.err()).toContain("the handoff did not finish");
      expect(res.err()).toContain(text);
      expect(handoffRow(t)?.used_at).not.toBeNull();
      const failed = t.events("done.handoff-failed");
      expect(failed).toHaveLength(1);
      expect(String(failed[0]?.data.reason)).toContain(text);
      expect(t.events("done.handoff-completed")).toHaveLength(0);
      if (text === "git broke") {
        expect(t.sessionRow()?.status).toBe("gone");
        expect(String(failed[0]?.data.reason)).toContain("could not remove the worktree");
      }
    },
  );

  test("no early success: a paused removal keeps devd done waiting", async () => {
    const t = setup();
    t.schedule();
    let release: () => void = () => {};
    t.git.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.git.fail = "git broke";
    const clock = new StepClock(5_000);
    const res = t.done(clock);
    const seen: { code: number | null } = { code: null };
    const waiting = res.code.then((c) => {
      seen.code = c;
    });
    try {
      // Wait until the session row is gone, i.e. the stop finished and the removal is paused.
      for (let i = 0; i < 400 && t.sessionRow()?.status !== "gone"; i++) await nap();
      expect(t.sessionRow()?.status).toBe("gone");
      await drive(clock, 5);
      expect(seen.code).toBeNull();
      release();
      await Promise.all(t.children);
      await drive(clock, 3);
      await waiting;
      expect(seen.code).toBe(1);
    } finally {
      release();
      await Promise.all(t.children);
      await drive(clock, 25);
      await waiting;
    }
    expect(res.err()).toContain("the handoff did not finish");
  });
});

describe("devd done when nothing confirms the stop", () => {
  test("a detach that nothing runs times out after 20 s", async () => {
    const t = setup();
    const clock = new PacedClock(5_000);
    const res = t.done(clock);
    expect(await res.code).toBe(1);
    expect(res.err()).toContain("the stop is not confirmed after 20 s");
    const waited = clock.now() - 5_000;
    expect(waited).toBeGreaterThanOrEqual(20_000);
    expect(waited).toBeLessThan(21_000);
  });

  test("the blocked form with a stop that fails reports the error", async () => {
    const t = setup();
    t.schedule();
    t.runner.stopError = "would not die";
    const res = t.done(new PacedClock(5_000), ["done", "--card", "A-1", "--blocked", "need help"]);
    expect(await res.code).toBe(1);
    await Promise.all(t.children);
    expect(res.err()).toContain("the handoff did not finish");
    expect(res.err()).toContain("the blocked form for card A-1");
    expect(res.err()).toContain("would not die");
  });

  test("events of other handoffs never count; only this handoff's own does", async () => {
    const t = setup();
    t.store.appendEvent("done.handoff-completed", { handoff_id: "other-1" });
    t.store.appendEvent("done.handoff-failed", { handoff_id: "other-2", reason: "x" });
    const clock = new StepClock(5_000);
    const res = t.done(clock);
    let code: number | null = null;
    res.code.then((c) => {
      code = c;
    });
    await drive(clock, 5);
    t.store.appendEvent("done.handoff-completed", { handoff_id: "other-3" });
    t.store.appendEvent("done.handoff-failed", { handoff_id: "other-4", reason: "y" });
    await drive(clock, 14);
    expect(code).toBeNull();
    await drive(clock, 3);
    expect(await res.code).toBe(1);
    expect(res.err()).toContain("the stop is not confirmed after 20 s");

    const second = setup();
    const own = new StepClock(5_000);
    let id = "";
    second.runner.onDetach = (argv) => {
      id = argv[1] ?? "";
    };
    const run = second.done(own);
    let result: number | null = null;
    run.code.then((c) => {
      result = c;
    });
    await drive(own, 3);
    second.store.appendEvent("done.handoff-completed", { handoff_id: "other-1" });
    await drive(own, 3);
    expect(result).toBeNull();
    second.store.appendEvent("done.handoff-completed", { handoff_id: id });
    await drive(own, 2);
    expect(await run.code).toBe(0);
  });
});

describe("devd done-handoff records only the real call's result", () => {
  test("an unknown id, a replay, an in-session call and a lock failure add no failure", async () => {
    const t = setup();
    const unknown = await t.handoff("00000000-0000-4000-8000-00000000abcd");
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("no such handoff");
    expect(t.events("done.handoff-failed")).toEqual([]);

    const clock = new StepClock(5_000);
    let id = "";
    t.runner.onDetach = (argv) => {
      id = argv[1] ?? "";
    };
    let release: () => void = () => {};
    let real: Promise<{ code: number; out: string; err: string }> | null = null;
    const waiting = t.done(clock);
    try {
      await drive(clock, 2);

      const inside = await t.handoff(id, INSIDE);
      expect(inside.code).toBe(1);
      expect(inside.err).toContain("runs inside the session");

      const lock = await sessionsLock({ lockDir: join(t.home, ".devd", "locks"), clock });
      if (!lock.ok) throw new Error(lock.error);
      const busy = await t.handoff(id, {}, new FakeClock(0));
      lock.value.release();
      expect(busy.code).toBe(1);
      expect(busy.err).toContain("another devd session command is running");
      expect(t.events("done.handoff-failed")).toEqual([]);

      // The real call pauses inside its stop; a replay meanwhile cannot take the lock.
      t.runner.stopGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      real = t.handoff(id);
      for (let i = 0; i < 400 && t.runner.stops.length === 0; i++) await nap();
      expect(t.runner.stops).toHaveLength(1);
      const paused = await t.handoff(id, {}, new FakeClock(0));
      expect(paused.code).toBe(1);
      expect(paused.err).toContain("another devd session command is running");
      expect(t.events("done.handoff-failed")).toEqual([]);
      release();
      expect((await real).code).toBe(0);
      const replay = await t.handoff(id);
      expect(replay.code).toBe(1);
      expect(replay.err).toContain("was already used");
      await drive(clock, 2);
      expect(await waiting.code).toBe(0);
      expect(t.events("done.handoff-failed")).toEqual([]);
    } finally {
      release();
      if (real !== null) await real;
      await drive(clock, 25);
      await waiting.code;
    }
    expect(t.events("done.handoff-completed")).toHaveLength(1);
  });
});
