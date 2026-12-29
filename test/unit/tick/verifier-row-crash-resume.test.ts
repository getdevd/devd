/** A tick pass on the real scan resumes a gone Engineer that has a later ended verifier. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CARD = "A-1";
const ENG = "00000000-0000-4000-8000-000000000001";
const VER = "00000000-0000-4000-8000-000000000002";
const QUIET_PANE = ["", "─".repeat(40), "❯ ", "─".repeat(40)].join("\n");

/** A devd home with a one-machine config and a store: a gone Engineer, then a later verifier. */
function scanWorld(verifier: "ended" | "live") {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW - 3_600_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const cwd = tempDir();
  const row = (id: string, name: string, startedAt: number): NewSession => ({
    session_id: id,
    name,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd,
    status: "running",
    started_at: startedAt,
    ...(name.startsWith("ver:") ? { verifier: true } : {}),
  });
  store.insertSession(row(ENG, `eng:${CARD}`, 1_000));
  store.recordSessionExit(ENG, null);
  store.insertSession(row(VER, `ver:${CARD}`, 2_000));
  if (verifier === "ended") store.recordSessionExit(VER, "done");
  store.close();
  const runner = new FakeSessionRunner(async () => {
    throw new Error("a scan runs no devd call");
  });
  runner.statusOf.set(VER, ok("running"));
  runner.activityOf.set(VER, ok({ quiet_s: 0, tool_running: false }));
  runner.idleOf.set(VER, ok(null));
  runner.paneOf.set(VER, ok(QUIET_PANE));
  /** `devd scan --tl p --json` in this process on this home. */
  const scan = async () => {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(NOW),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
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
    };
    const code = await main(["scan", "--tl", "p", "--json"], deps);
    return { code, out, err: errText };
  };
  return { home, scan };
}

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world() {
  const rig = scanWorld("ended");
  const dir = tempDir();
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
    projects: { p: { repo: "/r", connection: "c" } },
    machines: { hq: { slots: 4 } },
    maxEngineers: 4,
  };
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(rig.home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  fake.put(CARD, "In Progress", "crashed");
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: config.machines ?? {},
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => {
        const r = await rig.scan();
        return { exitCode: r.code, stdout: r.out, stderr: r.err };
      },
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
    await produceRules("p", ctx);
    clock.advance(120_000);
  };
  return { tick, runner, store, id: ENG };
}

describe("a gone Engineer with a later ended verifier", () => {
  test("the tick resumes the Engineer once with cause crash, never the verifier", async () => {
    const w = world();
    await w.tick();
    await w.tick();
    expect(w.runner.resumes).toEqual([w.id]);
    const acts = w.store.eventsOfKind("tick.act");
    expect(acts.map((e) => e.data.action)).toEqual(["resume"]);
    expect(w.store.lastAutoResumeAt(w.id, "crash")).not.toBeNull();
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
  });
});
