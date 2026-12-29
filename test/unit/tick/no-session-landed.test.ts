/** A landed card with no Engineer to find: no lookup error, no resume. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { stopFinished } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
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
const down = (card: string, machine: string, attention: "gone" | "blocked"): Row => ({
  project: "p",
  card_id: card,
  machine,
  attention,
  exit_reason: null,
  blocked_reason: null,
  unread_count: 0,
});

/** The card landed and has a post-merge criterion with no verdict: it is in verify. */
function landed(store: Store, card: string): void {
  store.saveCardText({
    card_id: LinearId.parse(card),
    connection: "c",
    title: `card ${card}`,
    description: "## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n",
    saved_at: START,
  });
  store.recordLanding(CardId.parse(card), "a".repeat(40));
}

const noSession = (store: Store) =>
  store.eventsOfKind("tick.error").filter((e) => JSON.stringify(e.data).includes("no session for"));

const gone = (store: Store, card: string, machine: string): void => {
  insertOpen(store, {
    session_id: "00000000-0000-4000-8000-0000000000e2",
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine,
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: START,
  });
  store.recordSessionExit("00000000-0000-4000-8000-0000000000e2", null);
};

describe("a landed card has no Engineer lookup", () => {
  const cases: [string, string][] = [
    ["A-1", "hq"],
    ["A-7", "w1"],
  ];
  for (const [card, machine] of cases) {
    test(`gone and stop rows record no error (${card} on ${machine})`, async () => {
      const rows = [
        idle(card, machine),
        down(card, machine, "gone"),
        down(card, machine, "blocked"),
      ];
      const w = world(card, "In Review", rows);
      landed(w.store, card);
      for (let i = 0; i < 5; i++) {
        w.ctx.boxCounts = new Map();
        await stopFinished(w.ctx, "p", rows);
        await produceRules("p", w.ctx);
      }
      expect(noSession(w.store)).toHaveLength(0);
      expect(w.local.resumes).toHaveLength(0);
      w.store.close();
    });
  }

  const machines = ["hq", "w1"];
  for (const machine of machines) {
    test(`a landed card with a gone Engineer on ${machine} starts no resume`, async () => {
      const rows = [down("A-1", machine, "gone"), down("A-1", machine, "blocked")];
      const w = world("A-1", "In Review", rows);
      landed(w.store, "A-1");
      gone(w.store, "A-1", machine);
      for (let i = 0; i < 5; i++) await produceRules("p", w.ctx);
      // hq resumes through life.runner, a worker through runnerFor.
      const hq = w.ctx.life.runner;
      expect(hq instanceof StubRunner).toBe(true);
      expect(hq instanceof StubRunner ? hq.resumes : []).toHaveLength(0);
      expect(w.local.resumes).toHaveLength(0);
      expect(noSession(w.store)).toHaveLength(0);
      w.store.close();
    });
  }

  test("a card in progress with no session still records the error", async () => {
    const rows = [idle("A-1", "hq"), down("A-1", "hq", "gone")];
    const w = world("A-1", "In Progress", rows);
    await stopFinished(w.ctx, "p", rows);
    await produceRules("p", w.ctx);
    expect(noSession(w.store).length).toBeGreaterThan(0);
    w.store.close();
  });
});
