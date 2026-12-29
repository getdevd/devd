import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { PaneReading } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "00000000-0000-4000-8000-000000000001";
const VER = "00000000-0000-4000-8000-000000000002";
/** A runner whose pane shows a quiet session with no tool running. */
class QuietRunner extends StubRunner {
  busy = false;
  override async activity() {
    const reading: PaneReading = { tool_running: this.busy, quiet_s: 999 };
    return ok(reading);
  }
}

const T0 = 10_000_000;
const MIN = 60_000;
const TREE = "a".repeat(40);
const BASE = "b".repeat(40);

type Opts = { verdict?: "PASS" | "FAIL"; verdictTree?: string; park?: "tick" | "owner" | "none" };

function setup(o: Opts = {}) {
  const dir = tempDir("devd-recover-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new QuietRunner();
  const row = (id: string, verifier: boolean): Parameters<Store["insertSession"]>[0] => ({
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: dir,
    status: "running",
    started_at: T0 - 100 * MIN,
    ...(verifier ? { verifier: true } : {}),
  });
  store.insertSession(row(ENG, false));
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "In Progress",
    state_name: "In Progress",
    url: "",
    refreshed_at: T0,
  });
  store.recordReviewVerdict({
    card_id: "A-1",
    base_commit: BASE,
    head_tree: o.verdictTree ?? TREE,
    round: 1,
    verdict: o.verdict ?? "PASS",
    findings: "[]",
  });
  const park = o.park ?? "tick";
  if (park !== "none") {
    store.appendEvent("card.parked", {
      card: "A-1",
      project: "p1",
      reason: "no progress for 30 minutes",
      by: park === "tick" ? "tick" : "someone",
      until: null,
      ...(park === "tick" ? { cause: "no-progress" } : {}),
    });
  }
  // The Engineer is stopped, as the no-progress rule leaves it.
  store.recordSessionExit(ENG, park === "none" ? "idle" : "stop");
  runner.status_.set(ENG, "stopped");
  const git: GitRunner = async () => ok({ exitCode: 0, stdout: `${TREE}\n`, stderr: "" });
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
  const config = Config.parse({ projects: { p1: { repo: "/r/o/p" } } });
  const ctx: TickCtx = {
    config,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          rows: [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: "stop" }],
        }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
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
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const tick = async () => {
    clock.advance(MIN);
    await produceRules("p1", ctx);
  };
  return { store, runner, clock, tick, dir, row };
}

describe("recoverReviewed", () => {
  test("a parked Engineer with a PASS review for the branch is resumed once for its step", async () => {
    const t = setup();
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([ENG]);
    expect(t.store.eventsOfKind("tick.recovered")).toHaveLength(1);
    expect(t.store.eventsOfKind("tick.recovered")[0]?.data).toMatchObject({ step: "verify" });
    expect(t.store.latestParkEvent("A-1", "p1")?.kind).toBe("card.unparked");
    // The Engineer stops again at the same step: devd sends no second continuation.
    t.store.recordSessionExit(ENG, "stop");
    t.runner.status_.set(ENG, "stopped");
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([ENG]);
    expect(t.store.eventsOfKind("tick.recovered")).toHaveLength(1);
  });

  test("a failed review records a blocker with its owner and resumes nothing", async () => {
    const t = setup({ verdict: "FAIL" });
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([]);
    const blockers = t.store.eventsOfKind("tick.blocker");
    expect(blockers).toHaveLength(1);
    expect(blockers[0]?.data).toMatchObject({ card: "A-1", owner: "tl:p1" });
    expect(String(blockers[0]?.data.evidence)).toContain("FAIL");
    expect(t.store.latestParkEvent("A-1", "p1")?.kind).toBe("card.parked");
  });

  test("a PASS for another tree is stale: a blocker and no resume", async () => {
    const t = setup({ verdictTree: "c".repeat(40) });
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([]);
    expect(String(t.store.eventsOfKind("tick.blocker")[0]?.data.evidence)).toContain("stale");
    expect(t.store.eventsOfKind("tick.blocker")).toHaveLength(1);
  });

  test("a park that an operator set holds: no resume and no blocker", async () => {
    const t = setup({ park: "owner" });
    await t.tick();
    await t.tick();
    expect(t.runner.resumes).toEqual([]);
    expect(t.store.eventsOfKind("tick.blocker")).toHaveLength(0);
    expect(t.store.eventsOfKind("card.unparked")).toHaveLength(0);
  });

  test("an Engineer stopped idle with a PASS review is resumed too", async () => {
    const t = setup({ park: "none" });
    await t.tick();
    expect(t.runner.resumes).toEqual([ENG]);
  });
});

describe("handOffVerifierEdits", () => {
  test("an unread edit request goes to the Engineer once and the verifier slot is released", async () => {
    // A failed review keeps the recovery rule out: only the hand-off acts on this Engineer.
    const t = setup({ park: "none", verdict: "FAIL" });
    t.store.insertSession(t.row(VER, true));
    t.runner.status_.set(VER, "running");
    t.store.appendEvent("verify.started", { card: "A-1", session: VER, commit: BASE, seq: 1 });
    const id = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p1",
      to: "eng:A-1",
      text: "Edit request: fix the typo in README",
    });
    t.store.setIdleSince(VER, T0 + 1);
    for (let i = 0; i < 8; i++) await t.tick();
    const sent = t.store
      .messagesOf([ENG])
      .filter((m) => m.from_addr === "tick" && m.text.includes("typo"));
    expect(sent).toHaveLength(1);
    expect(t.store.getMessage(id)?.acked_at).not.toBeNull();
    expect(t.store.eventsOfKind("verify.edit-handoff")).toHaveLength(1);
    expect(t.runner.stops).toContain(VER);
    expect(t.runner.resumes.filter((s) => s === ENG)).toHaveLength(1);
    expect(t.store.hasTickAct(`verify-edit-resume:${id}`)).toBe(true);
    expect(t.store.eventsOfKind("verify.idle-paused")).toHaveLength(1);
  });

  test("a request the verifier already read still goes on, and a busy verifier is released later", async () => {
    const t = setup({ park: "none", verdict: "FAIL" });
    t.store.insertSession(t.row(VER, true));
    t.runner.status_.set(VER, "running");
    t.runner.busy = true;
    t.store.appendEvent("verify.started", { card: "A-1", session: VER, commit: BASE, seq: 1 });
    const id = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p1",
      to: "eng:A-1",
      text: "Edit request: fix the typo in README",
      acked: true,
    });
    t.store.setIdleSince(VER, T0 + 1);
    for (let i = 0; i < 8; i++) await t.tick();
    expect(t.store.eventsOfKind("verify.edit-handoff")).toHaveLength(1);
    expect(t.runner.stops).not.toContain(VER);
    t.runner.busy = false;
    // The busy passes failed the step in a row, so it is held; its retry time must pass first.
    t.clock.advance(10 * 60_000);
    t.store.setIdleSince(VER, t.clock.now());

    await t.tick();
    expect(t.runner.stops.filter((x) => x === VER)).toHaveLength(1);
    // The refused resume backs off; the handoff retries it until the Engineer holds the worktree.
    t.clock.advance(60 * MIN);
    await t.tick();
    await t.tick();
    expect(t.store.eventsOfKind("verify.edit-handoff")).toHaveLength(1);
    expect(t.store.hasTickAct(`verify-edit-resume:${id}`)).toBe(true);
  });

  test("only a marked message asks for an edit", async () => {
    const t = setup({ park: "none", verdict: "FAIL" });
    t.store.insertSession(t.row(VER, true));
    t.runner.status_.set(VER, "running");
    t.store.appendEvent("verify.started", { card: "A-1", session: VER, commit: BASE, seq: 1 });
    const send = (text: string) =>
      t.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p1",
        to: "eng:A-1",
        text,
      });
    const reports = [
      "The fix is verified; no further action needed.",
      "Fixed the typo in README and added the test.",
      "Update complete; no change needed",
      "Please change the retry limit in src/foo.ts",
    ].map(send);
    t.clock.advance(1_000);
    t.store.setIdleSince(VER, t.clock.now());
    t.clock.advance(10 * MIN);
    for (let i = 0; i < 4; i++) await t.tick();
    expect(t.store.eventsOfKind("verify.edit-handoff")).toHaveLength(0);
    for (const id of reports) {
      expect(t.store.getMessage(id)?.acked_at).toBeNull();
      expect(t.store.hasTickAct(`verify-edit:${id}`)).toBe(false);
    }
    expect(t.runner.stops).not.toContain(VER);
    send("  EDIT REQUEST: rename the flag in src/foo.ts");
    t.clock.advance(1_000);
    t.store.setIdleSince(VER, t.clock.now());
    t.clock.advance(10 * MIN);
    for (let i = 0; i < 4; i++) await t.tick();
    expect(t.store.eventsOfKind("verify.edit-handoff")).toHaveLength(1);
  });

  test("a message that asks for no edit stays unacked and leaves the Engineer stopped", async () => {
    const t = setup({ park: "none", verdict: "FAIL" });
    t.store.insertSession(t.row(VER, true));
    t.runner.status_.set(VER, "running");
    t.store.appendEvent("verify.started", { card: "A-1", session: VER, commit: BASE, seq: 1 });
    const id = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p1",
      to: "eng:A-1",
      text: "Verified: all criteria hold, no change needed. The fix is verified; nothing to add.",
    });
    t.store.setIdleSince(VER, T0 + 1);
    for (let i = 0; i < 8; i++) await t.tick();
    expect(t.store.getMessage(id)?.acked_at).toBeNull();
    expect(t.store.hasTickAct(`verify-edit:${id}`)).toBe(false);
    expect(t.store.eventsOfKind("verify.edit-handoff")).toHaveLength(0);
    expect(t.runner.resumes.filter((s) => s === ENG)).toHaveLength(0);
  });

  test("a verifier that resumes after its handoff is not released again", async () => {
    const t = setup({ park: "none", verdict: "FAIL" });
    t.store.insertSession(t.row(VER, true));
    t.runner.status_.set(VER, "running");
    t.store.appendEvent("verify.started", { card: "A-1", session: VER, commit: BASE, seq: 1 });
    t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p1",
      to: "eng:A-1",
      text: "edit request: fix the typo",
    });
    t.store.setIdleSince(VER, T0 + 1);
    for (let i = 0; i < 8; i++) await t.tick();
    expect(t.runner.stops.filter((x) => x === VER)).toHaveLength(1);
    // The fix landed and the verifier runs again; it later goes idle with no tool running.
    t.clock.advance(MIN);
    t.store.recordSessionExit(ENG, "stop");
    expect(t.store.markSessionResumed(VER)).toBe(true);
    t.runner.status_.set(VER, "running");
    t.clock.advance(60 * MIN);
    t.store.setIdleSince(VER, t.clock.now());
    await t.tick();
    await t.tick();
    expect(t.runner.stops.filter((x) => x === VER)).toHaveLength(1);
    expect(t.store.getSession(VER)?.status).toBe("running");
  });
});
