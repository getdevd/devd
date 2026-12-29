import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { capOf, ExitReason, Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Records the pending ids the store held at each resume, and the order of runner and cap calls. */
class Watching extends StubRunner {
  seen: number[][] = [];
  log: string[];
  peek: () => number[] = () => [];
  onResume: () => void = () => {};
  constructor(log: string[]) {
    super();
    this.log = log;
  }
  override async resume(s: SessionRef): Promise<Result<void, SessionError>> {
    this.seen.push(this.peek());
    this.onResume();
    this.log.push("resume");
    return super.resume(s);
  }
}

/** A gone Engineer of card A-1 that ended with `reason`. */
function rig(reason: string | null) {
  const dir = tempDir("devd-blocked-held-");
  mkdirSync(join(dir, ".devd"), { recursive: true });
  const clock = new FakeClock(10 * 3_600_000);
  const opened = Store.open(join(dir, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const log: string[] = [];
  const runner = new Watching(log);
  const cwd = join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    ensure: async () => ok(undefined),
  };
  insertOpen(store, {
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd,
    status: "running",
    started_at: 9 * 3_600_000,
  });
  if (reason !== null) store.recordSessionExit("s1", ExitReason.parse(reason));
  else store.recordSessionExit("s1", null);
  const pending = () => store.pendingMessages(["eng:A-1", "s1"]).map((m) => m.id);
  runner.peek = pending;
  return { store, runner, deps, clock, log, dir, pending };
}

async function recovered(reason: string | null) {
  const t = rig(reason);
  const id = t.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "eng:A-1",
    text: "answer",
  });
  t.clock.advance(10 * 60_000);
  await recoverFor("eng:A-1", t.deps, {});
  return { resumes: t.runner.resumes.length, pending: t.pending(), id };
}

describe("recovery of a gone blocked Engineer", () => {
  test("a pending answer neither resumes it nor is acked", async () => {
    const r = await recovered("blocked");
    expect(r.resumes).toBe(0);
    expect(r.pending).toEqual([r.id]);
  });

  test("wall-time, stop and idle stay held; no reason (a crash) still recovers", async () => {
    for (const reason of ["wall-time", "stop", "idle"]) {
      expect((await recovered(reason)).resumes).toBe(0);
    }
    expect((await recovered(null)).resumes).toBe(1);
  });

  test("an explicit resume starts it with the answer id seen, and the answer stays pending", async () => {
    const t = rig("blocked");
    const id = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "answer",
    });
    const res = await resumeSession({ session: "eng:A-1", message: "continue", env: {} }, t.deps);
    expect(res.ok).toBe(true);
    expect(t.runner.seen).toEqual([[id]]);
    expect(t.pending()).toEqual([id]);
  });

  test("the tick cap rule raises the cap first, then resumes", async () => {
    const t = rig("blocked");
    for (let i = 1; i <= 9; i++)
      t.store.recordReviewVerdict({
        card_id: "A-1",
        base_commit: "b",
        head_tree: `tree-${i}`,
        round: i,
        verdict: "FAIL",
        findings: "[]",
      });
    t.store.appendEvent("review.refused", { card: "A-1", reason: "cap-reached" });
    t.store.appendEvent("card.blocked", { card: "A-1", session: "s1", reason: "cap" });
    t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "wait",
    });
    const capNow = () => capOf("normal", t.store.reviewBudget("A-1"));
    const full = capNow();
    expect(t.store.reviewBudget("A-1").rounds_used).toBe(full);
    t.runner.onResume = () => t.log.push(`cap ${capNow()}`);
    const path = join(t.dir, "config.json");
    writeFileSync(path, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
    const loaded = loadConfig(path);
    if (!loaded.ok) throw new Error("config");
    const never = async (): Promise<never> => {
      throw new Error("no worker");
    };
    const ctx: TickCtx = {
      config: loaded.value,
      tracker: () => {
        throw new Error("no tracker");
      },
      unlocked: async (body) => body(),
      lockLost: null,
      store: t.store,
      life: t.deps,
      version: "0.0.0",
      env: {},
      seams: {
        scan: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            rows: [{ card_id: "A-1", machine: "hq", attention: "blocked", blocked_reason: "cap" }],
          }),
          stderr: "",
        }),
        raiseCap: async () => {
          t.log.push("raise");
          t.store.raiseReviewCap("A-1");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: { live: never, stopUnit: never },
      },
      escalation: { to: [], afterTicks: 1 },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    const rules = await import("../../../src/tick/rules.ts");
    await rules.produceRules("p", ctx);
    expect(t.log).toEqual(["raise", `cap ${full + 1}`, "resume"]);
  });

  test("devd resume starts it, the runner sees the answer id and the answer stays pending", async () => {
    const t = rig("blocked");
    const id = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-1",
      text: "answer",
    });
    writeFileSync(
      join(t.dir, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p: { repo: "/r/o/one" } } }),
    );
    const { factory } = fakeFactory({});
    const never = () => {
      throw new Error("not used");
    };
    const deps: CliDeps = {
      clock: t.clock,
      env: { HOME: t.dir },
      cwd: t.dir,
      out: () => {},
      err: () => {},
      which: () => null,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: factory,
      reviewer: never,
      verifyResults: never,
      runner: () => t.runner,
      git: () => NO_GIT,
      codeHost: never,
      readStdin: async () => "",
    };
    const code = await main(["resume", "eng:A-1", "--message", "continue"], deps);
    expect(code).toBe(0);
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.seen).toEqual([[id]]);
    expect(t.pending()).toEqual([id]);
  });
});
