/** A model in use with no price row, or a row over 90 days old, is told to the EM once. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { stalePrices } from "../../../src/tick/stale-prices.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 10, 27, 12);
const DAY = 86_400_000;
const START = NOW - 30 * DAY;
const usage = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

const never = async (): Promise<never> => {
  throw new Error("no such call");
};

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(
    {
      session_id: "s1",
      name: "eng:C-1",
      role: "engineer",
      card_id: "C-1",
      project: null,
      machine: "w1",
      runtime: "remote",
      handle: "s1",
      cwd: "/x",
      status: "running",
      started_at: START,
    },
    { at: START },
  );
  const told: string[] = [];
  /** A fresh context each call, as a new process has. */
  const ctx = (config: Config = {}): TickCtx => ({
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
      told.push(argv[2] ?? "");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const turnOn = (model: string, daysAgo: number) =>
    store.recordSegmentMessages("s1", [
      {
        id: `${model}-${daysAgo}`,
        model,
        tool: "claude",
        cli_version: "1",
        at: NOW - daysAgo * DAY,
        usage,
      },
    ]);
  return { ctx, told, turnOn, dir };
}

test("a model in use with no row is told once, even from a fresh context", async () => {
  const { ctx, told, turnOn } = rig();
  turnOn("new-model", 1);
  await stalePrices(ctx(), "p");
  await stalePrices(ctx(), "p");
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("new-model is in use and has no price row");
});

test("a model named only by a turn 20 days ago is not in use", async () => {
  const { ctx, told, turnOn } = rig();
  turnOn("old-model", 20);
  await stalePrices(ctx(), "p");
  expect(told).toEqual([]);
});

test("a config model whose newest row is over 90 days old is told once, and a new row clears it", async () => {
  const { ctx, told, dir } = rig();
  const row = (effective_from: string) => ({
    provider: "anthropic",
    model: "old-model",
    effective_from,
    input: 1,
    cache_write: 1,
    cache_read: 1,
    output: 1,
    source: "test",
  });
  mkdirSync(join(dir, ".devd"), { recursive: true });
  const file = join(dir, ".devd", "prices.json");
  writeFileSync(file, `{"rows":[\n${JSON.stringify(row("2026-01-01"))}\n]}\n`);
  const config: Config = { claude_model: "old-model" };
  await stalePrices(ctx(config), "p");
  await stalePrices(ctx(config), "p");
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("old-model");
  expect(told[0]).toContain("2026-01-01");
  writeFileSync(
    file,
    `{"rows":[\n${JSON.stringify(row("2026-01-01"))},\n${JSON.stringify(row("2026-11-20"))}\n]}\n`,
  );
  await stalePrices(ctx(config), "p");
  expect(told).toHaveLength(1);
});
