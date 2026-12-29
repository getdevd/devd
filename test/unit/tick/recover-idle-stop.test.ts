import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store, VerificationRow } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { PaneReading } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "00000000-0000-4000-8000-000000000001";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const TREE = "a".repeat(40);
const TREE2 = "c".repeat(40);
const BASE = "b".repeat(40);

class QuietRunner extends StubRunner {
  override async activity() {
    const reading: PaneReading = { tool_running: false, quiet_s: 999 };
    return ok(reading);
  }
}

type Opts = { verdict?: "PASS" | "FAIL" | "none"; full?: boolean; tree?: string };

function setup(o: Opts = {}) {
  const dir = tempDir("devd-idle-recover-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new QuietRunner();
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Progress", "card A-1", "", { project: "p1" });
  store.insertSession({
    session_id: ENG,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ENG,
    cwd: dir,
    status: "running",
    started_at: T0 - MIN,
  });
  runner.status_.set(ENG, "running");
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "In Progress",
    state_name: "In Progress",
    url: "",
    refreshed_at: T0,
  });
  const verdict = o.verdict ?? "PASS";
  if (verdict !== "none")
    store.recordReviewVerdict({
      card_id: "A-1",
      base_commit: BASE,
      head_tree: TREE,
      round: 1,
      verdict,
      findings: "[]",
    });
  if (o.full === true)
    store.putVerification(
      VerificationRow.parse({
        card_id: CardId.parse("A-1"),
        base_commit: BASE,
        tree_id: TREE,
        passed: true,
        verified_at: T0,
        result: {},
      }),
      "full",
    );
  let tree = o.tree ?? TREE;
  const git: GitRunner = async () => ok({ exitCode: 0, stdout: `${tree}\n`, stderr: "" });
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    ensure: async () => ok(undefined),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    git,
  };
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p1: { repo: "/r", connection: "c" } },
    watchdog: { idle_minutes: 10 },
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { K: "k" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: none,
      spawn: none,
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: none,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const tick = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await produceRules("p1", ctx);
  };
  /** The Engineer idles past the limit and the tick stops it. */
  const idleStop = async () => {
    const before = store.eventsOfKind("session.stop-reason").length;
    await tick(11);
    expect(store.eventsOfKind("session.stop-reason").length).toBe(before);
    await tick(5);
    expect(store.eventsOfKind("session.stop-reason").length).toBe(before + 1);
  };
  const state = () => fake.cards.get("A-1")?.state.name;
  return {
    store,
    runner,
    clock,
    tick,
    idleStop,
    state,
    setTree: (t: string) => {
      tree = t;
    },
  };
}

describe("an idle stop of a reviewed Engineer", () => {
  test("a full pass: resumed with ship, card stays In Progress, no ready act", async () => {
    const t = setup({ full: true });
    await t.idleStop();
    expect(t.store.eventsOfKind("session.stop-reason").at(-1)?.data.reason).toBe("idle 10 minutes");
    await t.tick();
    expect(t.runner.resumes).toEqual([ENG]);
    const rec = t.store.eventsOfKind("tick.recovered");
    expect(rec).toHaveLength(1);
    expect(rec[0]?.data).toMatchObject({ step: "ship", tree: TREE });
    expect(t.state()).toBe("In Progress");
  });

  test("no full pass: the step is verify", async () => {
    const t = setup();
    await t.idleStop();
    await t.tick();
    expect(t.runner.resumes).toEqual([ENG]);
    expect(t.store.eventsOfKind("tick.recovered")[0]?.data).toMatchObject({ step: "verify" });
  });

  test("no review: the card stays In Progress and nothing resumes", async () => {
    const t = setup({ verdict: "none" });
    await t.idleStop();
    await t.tick();
    expect(t.runner.resumes).toEqual([]);
    expect(t.state()).toBe("In Progress");
  });

  test("a FAIL review: stays In Progress, one blocker, no resume", async () => {
    const t = setup({ verdict: "FAIL" });
    await t.idleStop();
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([]);
    // The card stays In Progress, so the recovery rule tells the TL once about the FAIL review.
    const b = t.store.eventsOfKind("tick.blocker");
    expect(b).toHaveLength(1);
    expect(String(b[0]?.data.evidence)).toContain("latest review is FAIL");
    expect(t.state()).toBe("In Progress");
  });

  test("a stale review: one blocker naming both trees, no resume", async () => {
    const t = setup({ tree: TREE2 });
    await t.idleStop();
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([]);
    const b = t.store.eventsOfKind("tick.blocker");
    expect(b).toHaveLength(1);
    expect(b[0]?.data.owner).toBe("tl:p1");
    expect(String(b[0]?.data.evidence)).toContain(TREE.slice(0, 12));
    expect(String(b[0]?.data.evidence)).toContain(TREE2.slice(0, 12));
    expect(t.state()).toBe("In Progress");
  });

  test("a second idle stop after the resume: one blocker, no second resume", async () => {
    const t = setup({ full: true });
    await t.idleStop();
    await t.tick();
    expect(t.runner.resumes).toEqual([ENG]);
    t.runner.status_.set(ENG, "running");
    await t.idleStop();
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([ENG]);
    expect(t.store.eventsOfKind("tick.recovered")).toHaveLength(1);
    const b = t.store.eventsOfKind("tick.blocker");
    expect(b).toHaveLength(1);
    expect(b[0]?.data.owner).toBe("tl:p1");
    expect(String(b[0]?.data.evidence)).toContain("ship");
    expect(String(b[0]?.data.evidence)).toContain(TREE);
    expect(t.state()).toBe("In Progress");
  });

  test("an idle mark from before a resume does not count", async () => {
    const t = setup({ full: true });
    t.store.appendEvent("session.stop-reason", {
      session: ENG,
      actor: "tick",
      reason: "idle 10 minutes",
    });
    t.clock.advance(MIN);
    t.store.recordSessionExit(ENG, "stop");
    t.store.markSessionResumed(ENG);
    t.clock.advance(MIN);
    t.store.recordSessionExit(ENG, "stop");
    await t.tick();
    expect(t.runner.resumes).toEqual([]);
    expect(t.store.eventsOfKind("tick.recovered")).toHaveLength(0);
  });
});
