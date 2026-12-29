/**
 * An operator stop of a blocked Engineer on another machine raises no blocked-no-ask. Such a
 * row is already gone with exit reason blocked, and its process can still run; the stop ends
 * it and records who stopped the attempt. Every other end stays visible to the audit.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { callerOf } from "../../../src/messages/address.ts";
import { type LifecycleDeps, stopSessionLocked } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../../../src/sessions/secret.ts";
import { blockedNoAsk } from "../../../src/tick/audit.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000d1";
const START = 1_800_000_000_000;
const HOUR = 3_600_000;

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

/** A worker runner whose process still runs, whose stop ends it, fails, or finds it ended. */
class Worker implements SessionRunner {
  outcome: "stopped" | "already-ended" | "fail" = "stopped";
  start = unexpected;
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;
  status: SessionRunner["status"] = async () => ok("running");
  stop: SessionRunner["stop"] = async () =>
    this.outcome === "fail" ? err({ kind: "status-failed", detail: "no route" }) : ok(this.outcome);
  resume: SessionRunner["resume"] = async () => ok(undefined);
}

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "acmeco",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: START,
  });
  const runner = new Worker();
  const life: LifecycleDeps = {
    store,
    runner: new Worker(),
    runnerFor: () => runner,
    machines: { hq: { slots: 4 }, acmeco: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  /** The session reports a block and its row ends with exit reason blocked. */
  const report = () => {
    clock.advance(1000);
    store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "why" });
  };
  const block = () => {
    report();
    store.recordSessionExit(ID, null);
  };
  const stop = (actor?: string) => stopSessionLocked(ID, life, "stop", undefined, actor);
  const flagged = () => {
    clock.advance(HOUR);
    return blockedNoAsk(store, clock.now()).map((s) => s.session_id);
  };
  const row = () => store.getSession(ID);
  const resume = () => {
    clock.advance(1000);
    store.markSessionResumed(ID);
  };
  return { store, runner, report, block, stop, flagged, row, resume };
}

describe("operator stop and the blocked-no-ask audit", () => {
  test("an operator-stopped session raises nothing", async () => {
    const w = world();
    w.block();
    expect(w.row()?.exit_reason).toBe("blocked");
    expect((await w.stop("owner")).ok).toBe(true);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.flagged()).toEqual([]);
  });

  test("a crashed session still raises it", () => {
    const w = world();
    w.block();
    expect(w.flagged()).toEqual([ID]);
  });

  test("a stop by the session itself still raises it", async () => {
    const w = world();
    w.block();
    expect((await w.stop(ID)).ok).toBe(true);
    expect(w.row()?.stop_actor).toBe(ID);
    expect(w.flagged()).toEqual([ID]);
  });

  test("a live self-stop after a block keeps the blocked outcome and stays flagged", async () => {
    const w = world();
    w.report();
    expect((await w.stop(ID)).ok).toBe(true);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.row()?.stop_actor).toBe(ID);
    expect(w.flagged()).toEqual([ID]);
  });

  test("a live stop by a rejected caller keeps the blocked outcome and stays flagged", async () => {
    const w = world();
    w.report();
    expect((await w.stop(undefined)).ok).toBe(true);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.flagged()).toEqual([ID]);
  });

  test("a live stop by a TL session keeps the blocked outcome and stays flagged", async () => {
    const w = world();
    w.report();
    expect((await w.stop("00000000-0000-4000-8000-0000000000e1")).ok).toBe(true);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.flagged()).toEqual([ID]);
  });

  test("a live operator stop after a block is skipped by its recorded actor", async () => {
    const w = world();
    w.report();
    expect((await w.stop("owner")).ok).toBe(true);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.row()?.stop_actor).toBe("owner");
    expect(w.flagged()).toEqual([]);
  });

  test("reason text that says operator does not suppress a session's own stop", () => {
    const w = world();
    w.block();
    expect(typeof w.store.recordStopOfGone).toBe("function");
    w.store.recordStopOfGone(ID, ID, "operator");
    expect(w.row()?.stop_reason).toBe("operator");
    expect(w.flagged()).toEqual([ID]);
  });

  test("a caller that callerOf rejects does not suppress", async () => {
    const w = world();
    w.block();
    const rejected = callerOf({ DEVD_SESSION_ID: "unknown-id" }, w.store);
    expect(rejected.ok).toBe(false);
    // stopCommand passes no actor for a rejected caller.
    expect((await w.stop(rejected.ok ? rejected.value.from : undefined)).ok).toBe(true);
    expect(w.row()?.stop_actor).toBeNull();
    expect(w.flagged()).toEqual([ID]);
  });

  test("a stop that finds the process already ended records no actor and stays flagged", async () => {
    const w = world();
    w.block();
    w.runner.outcome = "already-ended";
    expect((await w.stop("owner")).ok).toBe(true);
    expect(w.row()?.stop_actor).toBeNull();
    expect(w.flagged()).toEqual([ID]);
  });

  test("a restarted attempt does not inherit the skip", async () => {
    const w = world();
    w.block();
    await w.stop("owner");
    expect(w.flagged()).toEqual([]);
    w.resume();
    w.block();
    expect(w.row()?.stop_actor).toBeNull();
    expect(w.flagged()).toEqual([ID]);
  });

  test("attempt 2 holds the actor and reason; attempt 1 holds neither", async () => {
    const w = world();
    // Attempt 1 is live and ends in a plain stop.
    expect((await w.stop(undefined)).ok).toBe(true);
    expect(w.row()?.exit_reason).toBe("stop");
    expect(w.row()?.stop_actor).toBeNull();
    expect(w.row()?.stop_reason).toBeNull();
    w.resume();
    expect(w.row()?.stop_actor).toBeNull();
    w.block();
    await w.stop("owner");
    expect(w.row()?.stop_actor).toBe("owner");
    expect(w.row()?.stop_reason).toBe("stop");
  });

  test("a failed stop of a live attempt, then a crash, still raises it", async () => {
    const w = world();
    w.report();
    w.runner.outcome = "fail";
    expect((await w.stop("owner")).ok).toBe(false);
    expect(w.row()?.status).toBe("running");
    expect(w.row()?.stop_actor).toBeNull();
    w.store.recordSessionExit(ID, null);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.flagged()).toEqual([ID]);
  });
});

/** The same checks through `devd stop`, so the caller comes from the environment as in use. */
describe("devd stop records the caller that callerOf establishes", () => {
  const SECRET = "secret-of-d1";

  function cliWorld() {
    const home = tempDir("devd-operator-stop-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-opus-5-5" }),
    );
    const runner = new StubRunner();
    runner.status_.set(ID, "running");
    const path = join(home, ".devd", "devd.db");
    const store = <T>(f: (s: Store) => T): T => {
      const opened = Store.open(path, new FakeClock(START));
      if (!opened.ok) throw new Error(opened.error.kind);
      try {
        return f(opened.value);
      } finally {
        opened.value.close();
      }
    };
    store((s) => {
      s.insertSession({
        session_id: ID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: ID,
        cwd: "/w",
        status: "running",
        started_at: START,
        secret_hash: hashSessionSecret(SECRET),
      });
      s.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "why" });
    });
    const stop = async (env: Record<string, string>) => {
      const deps: CliDeps = {
        clock: new FakeClock(START),
        env: { HOME: home, ...env },
        cwd: home,
        out: () => {},
        err: () => {},
        which: () => null,
        probe: fakeProbe(),
        version: TEST_VERSION,
        tracker: () => {
          throw new Error("no tracker");
        },
        verifyCard: async () => {
          throw new Error("no verify");
        },
        reviewer: () => {
          throw new Error("no reviewer");
        },
        verifyResults: () => {
          throw new Error("no results");
        },
        runner: () => runner,
        git: gitRunner,
        codeHost: () => {
          throw new Error("no ship");
        },
        readStdin: async () => "{}",
      };
      return await main(["stop", "eng:A-1"], deps);
    };
    const flagged = () => store((s) => blockedNoAsk(s, START + HOUR).map((x) => x.session_id));
    const actor = () => store((s) => s.getSession(ID)?.stop_actor ?? null);
    return { stop, flagged, actor };
  }

  test("a call with no session id is the operator and is skipped", async () => {
    const w = cliWorld();
    expect(await w.stop({})).toBe(0);
    expect(w.actor()).toBe("owner");
    expect(w.flagged()).toEqual([]);
  });

  test("the session stopping itself is not the operator", async () => {
    const w = cliWorld();
    expect(await w.stop({ DEVD_SESSION_ID: ID, [SESSION_SECRET_VARIABLE]: SECRET })).toBe(0);
    expect(w.actor()).toBe(ID);
    expect(w.flagged()).toEqual([ID]);
  });

  test("a rejected caller records no actor and does not suppress", async () => {
    const w = cliWorld();
    await w.stop({ DEVD_SESSION_ID: ID, [SESSION_SECRET_VARIABLE]: "wrong" });
    expect(w.actor()).toBeNull();
    expect(w.flagged()).toEqual([ID]);
  });
});
