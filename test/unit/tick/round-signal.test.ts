/** A card over the review-round limit tells the TL once, also across a restart. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const config = Config.parse({
  claude_model: "claude-sonnet-5-5",
  step_up_rounds: 2,
  tiers: {
    low: { claude: "claude-haiku-5-5" },
    mid: { claude: "claude-sonnet-5-5" },
    high: { claude: "claude-opus-5-5" },
  },
  max_tier: "high",
});

const never = async (): Promise<never> => {
  throw new Error("no such call");
};

function open(path: string, clock: FakeClock): Store {
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

/** Gives the card `n` review rounds. */
function rounds(store: Store, n: number): void {
  for (let r = 1; r <= n; r++)
    store.recordReviewVerdict({
      card_id: "C-1",
      base_commit: "b",
      head_tree: `t${r}`,
      round: r,
      verdict: "FAIL",
      findings: "[]",
    });
}

function ctxOf(store: Store, clock: FakeClock, told: string[], dir: string): TickCtx {
  return {
    config,
    env: { HOME: dir },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async (argv) => {
      told.push(`${argv[1]}: ${argv[2]}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
}

test("a card over the round limit sends the TL one message, also after a restart", async () => {
  const mod = await import("../../../src/tick/round-signal.ts").catch(() => null);
  expect(mod?.roundSignal).toBeDefined();
  if (mod === null) throw new Error("the round signal is missing");
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(1_000_000);
  let store = open(path, clock);
  store.insertSession({
    session_id: "s1",
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: 1_000_000,
    launch_model: "claude-haiku-5-5",
  });
  const told: string[] = [];

  await mod.roundSignal(ctxOf(store, clock, told, dir), "p");
  expect(told).toEqual([]);

  // Three rounds is over the limit of two.
  rounds(store, 3);
  await mod.roundSignal(ctxOf(store, clock, told, dir), "p");
  await mod.roundSignal(ctxOf(store, clock, told, dir), "p");
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("tl:p");
  expect(told[0]).toContain("C-1");
  expect(told[0]).toContain("mid tier");
  // Two ticks left the running session on its model.
  expect(store.getSession("s1")?.launch_model).toBe("claude-haiku-5-5");

  store.close();
  store = open(path, clock);
  await mod.roundSignal(ctxOf(store, clock, told, dir), "p");
  expect(told).toHaveLength(1);
  store.close();
});

test("a run on the ceiling tier gets one message that names max_tier", async () => {
  const mod = await import("../../../src/tick/round-signal.ts").catch(() => null);
  if (mod === null) throw new Error("the round signal is missing");
  const dir = tempDir();
  const clock = new FakeClock(1_000_000);
  const store = open(join(dir, "devd.db"), clock);
  store.insertSession({
    session_id: "s1",
    name: "eng:C-1",
    role: "engineer",
    card_id: "C-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: 1_000_000,
    launch_model: "claude-sonnet-5-5",
  });
  rounds(store, 3);
  const told: string[] = [];
  const mid = Config.parse({ ...config, max_tier: "mid" });
  for (let i = 0; i < 2; i++)
    await mod.roundSignal({ ...ctxOf(store, clock, told, dir), config: mid }, "p");
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("raise max_tier");
  store.close();
});
