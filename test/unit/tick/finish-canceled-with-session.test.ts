/** A canceled card whose scan finds its Engineer is ended by the tick read. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { stopFinished } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

type Row = Record<string, unknown>;

function world(card: string, state: string, rows: Row[]) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 9, ssh: { host: "h", user: "u", key: "/k" } },
  };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r/p", connection: "c" } },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
    { id: "s-canceled", name: "Canceled", type: "canceled" },
  ]);
  fake.put(card, state, `card ${card}`);
  const local = new StubRunner();
  const life: LifecycleDeps = {
    store,
    clock,
    runner: addLiveTl(store, ["p"], clock.now()),
    runnerFor: () => local,
    machines,
    maxEngineers: 4,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
  };
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      worker: {
        live: async () =>
          ok({
            result: "ok",
            sessions: [],
            foreign: [],
            load1: 0,
            cores: 1,
            box: { n: 0, cap: 9 },
          }),
        stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  ctx.boxCounts = new Map();
  return { store, ctx, local };
}

const idle = (card: string, machine: string): Row => ({
  project: "p",
  card_id: card,
  machine,
  state: "running",
  attention: "quiet",
  idle_s: 400,
  tool_running: false,
});

describe("a canceled card whose scan finds its Engineer", () => {
  test("ends the card through endCard, with its ask closed", async () => {
    const rows = [idle("A-1", "hq")];
    const w = world("A-1", "Canceled", rows);
    w.store.insertSession({
      session_id: "se",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "A-1",
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "se",
      to: "tl:p",
      text: "which way?",
      card_id: "A-1",
    });
    await stopFinished(w.ctx, "p", rows);
    const row = w.store.getSession("se");
    expect([row?.state, row?.substate]).toEqual(["ended", "card-closed"]);
    expect(w.store.cardEvents("A-1").filter((e) => e.kind === "card.ended")).toHaveLength(1);
    expect(w.store.getMessage(ask)?.close_reason).toBe("card-finished");
    w.store.close();
  });
});
