import { expect, test } from "bun:test";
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

test("the idle stop of a handed-off verifier records its why", async () => {
  const t = setup({ park: "none", verdict: "FAIL" });
  t.store.insertSession(t.row(VER, true));
  t.runner.status_.set(VER, "running");
  t.store.appendEvent("verify.started", { card: "A-1", session: VER, commit: BASE, seq: 1 });
  t.store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p1",
    to: "eng:A-1",
    text: "Edit request: fix the typo in README",
  });
  t.store.setIdleSince(VER, T0 + 1);
  for (let i = 0; i < 8; i++) await t.tick();
  const exit = t.store.eventsOfKind("session.exit").find((e) => e.data.session === VER);
  expect(exit?.data.rule).toBe("idle");
  expect(exit?.data.why).toBe(
    "the verifier handed an edit request to the Engineer and has nothing to do",
  );
});
