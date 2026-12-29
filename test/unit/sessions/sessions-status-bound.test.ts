import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { checkSessions } from "../../../src/cli/poll.ts";
import { sessionsCommand } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { type SessionUsage, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_000_000;
const CONFIG: Config = { claude_model: "m", machines: {}, connections: {}, projects: {} };
const STEP_MS = 1_000;
const idOf = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

/** The wait of one usage read: under the 5 s read limit, so no read is cut. */
const READ_MS = 3_000;

/** A runner whose usage read counts its calls and waits READ_MS on the fake clock. */
class CountingRunner extends StubRunner {
  reads: string[] = [];
  readonly clock: FakeClock;
  constructor(clock: FakeClock) {
    super();
    this.clock = clock;
  }
  override async usage(s?: SessionRef): Promise<Result<SessionUsage | null, SessionError>> {
    this.reads.push(s?.sessionId ?? "");
    await new Promise<void>((resolve) => this.clock.timer(READ_MS, resolve));
    return ok(null);
  }
}

function setup(rows = 3) {
  const home = tempDir();
  const clock = new FakeClock(NOW);
  const runner = new CountingRunner(clock);
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let n = 1; n <= rows; n++) {
    store.insertSession({
      session_id: idOf(n),
      name: `eng:C-${n}`,
      role: "engineer",
      card_id: `C-${n}`,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: `h${n}`,
      cwd: "/",
      status: "running",
      started_at: n,
    });
    store.recordSessionExit(idOf(n), "done");
  }
  const life = (): lifecycle.LifecycleDeps => ({
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  });
  return { home, clock, runner, store, life };
}

function cliDeps(t: ReturnType<typeof setup>): { deps: CliDeps; out: string[]; errs: string[] } {
  const out: string[] = [];
  const errs: string[] = [];
  const deps: CliDeps = {
    clock: t.clock,
    env: { HOME: t.home },
    cwd: t.home,
    out: (s) => out.push(s),
    err: (s) => errs.push(s),
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => t.runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  return { deps, out, errs };
}

/** Lets the pending fake-clock waits of the usage reads end, one step at a time. */
async function settle<T>(t: ReturnType<typeof setup>, p: Promise<T>): Promise<T> {
  let done = false;
  const tracked = p.finally(() => {
    done = true;
  });
  for (let i = 0; i < 2_000 && !done; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.clock.advance(STEP_MS);
  }
  if (!done) throw new Error("the call did not end");
  return tracked;
}

afterEach(() => {
  spyOn(lifecycle, "refreshSessions").mockRestore();
});

describe("refreshSessions and final usage", () => {
  test("skipFinalUsage makes no usage read and leaves a gone row unchanged", async () => {
    const t = setup();
    const before = t.store.listSessions();
    const res = await settle(t, lifecycle.refreshSessions(t.life(), {}, { skipFinalUsage: true }));
    expect(res.ok).toBe(true);
    expect(t.runner.reads).toEqual([]);
    expect(t.store.listSessions()).toEqual(before);
    expect(t.store.listSessions().every((r) => r.final_usage_at === null)).toBe(true);
  });

  test("without the flag, each gone row with no final usage is read", async () => {
    const t = setup();
    const res = await settle(t, lifecycle.refreshSessions(t.life()));
    expect(res.ok).toBe(true);
    expect(t.runner.reads.sort()).toEqual([idOf(1), idOf(2), idOf(3)]);
  });
});

describe("who passes the flag", () => {
  test("the live status command passes skipFinalUsage: true", async () => {
    const t = setup();
    const spy = spyOn(lifecycle, "refreshSessions");
    const { deps } = cliDeps(t);
    await settle(t, sessionsCommand(["--json"], deps));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[2]).toEqual({ skipFinalUsage: true });
  });

  test("checkSessions passes no flag", async () => {
    const t = setup();
    const { deps } = cliDeps(t);
    const seen: unknown[][] = [];
    const refresh: typeof lifecycle.refreshSessions = async (...args) => {
      seen.push(args.slice(2));
      return ok({ rows: [], warnings: [] });
    };
    await checkSessions(deps, CONFIG, refresh);
    expect(seen).toEqual([[]]);
  });
});

describe("the status command does not wait for final usage", () => {
  test("rows whose reads would take 60 s each cause zero reads", async () => {
    const t = setup(5);
    const { deps, out } = cliDeps(t);
    const code = await settle(t, sessionsCommand(["--json"], deps));
    expect(code).toBe(0);
    expect(out.join("")).toContain(idOf(1));
    expect(t.runner.reads).toEqual([]);
  });
});
