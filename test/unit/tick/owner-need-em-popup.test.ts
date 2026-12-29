import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { holdOwnerNeeds } from "../../../src/tick/owner-need.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** Two owner-need passes with a fake tell; returns the need id and the lines told to the EM. */
async function passes(options: { reply?: string[] }) {
  const dir = tempDir();
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: { hq: { slots: 1 } },
    maxEngineers: 1,
  };
  const runner = new StubRunner();
  const { factory } = fakeFactory({ c: new FakeTracker(STATES) });
  const id = addOwnerNeed(store, {
    card: "A-1",
    what: "confirm the sandbox step",
    env: null,
    machine: "hq",
    project: "p",
    by: "owner",
    ...(options.reply === undefined ? {} : { reply: options.reply }),
  });
  const told: { to: string; text: string }[] = [];
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: config.machines ?? {},
      maxEngineers: 1,
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ({ ok: true, value: undefined }),
    },
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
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
    escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
    tell: async (argv) => {
      told.push({ to: String(argv[1]), text: String(argv[2]) });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const resume = async () => {};
  await holdOwnerNeeds(ctx, "p", resume);
  await holdOwnerNeeds(ctx, "p", resume);
  store.close();
  return { id, toEm: told.filter((t) => t.to === "em").map((t) => t.text) };
}

describe("the tick's message to the EM about a new owner need", () => {
  test("holds need:<id> and the default reply words, once", async () => {
    const { id, toEm } = await passes({});
    expect(toEm).toHaveLength(1);
    expect(toEm[0]).toContain(`need:${id}`);
    for (const word of [
      "yes",
      "no",
      "done",
      "accept",
      "redo",
      "approve",
      "reject",
      "grant",
      "skip",
    ])
      expect(toEm[0]).toContain(word);
    expect(toEm[0]).toContain("AskUserQuestion");
  });

  test("holds the need's own reply words instead of the default ones", async () => {
    const { id, toEm } = await passes({ reply: ["reconnected", "later"] });
    expect(toEm).toHaveLength(1);
    expect(toEm[0]).toContain(`need:${id}`);
    expect(toEm[0]).toContain("reconnected, later");
    expect(toEm[0]).not.toContain("approve");
  });
});
