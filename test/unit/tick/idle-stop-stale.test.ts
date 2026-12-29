import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

async function rig() {
  const mod = await import("../../../src/tick/rules.ts");
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(NOW);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const openStore = () => {
    const o = Store.open(path, clock);
    if (!o.ok) throw new Error(o.error.kind);
    return o.value;
  };
  const store = openStore();
  const ctxOf = (s: Store): TickCtx => {
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
    return {
      config,
      env: { K: "k" },
      tracker: factory,
      store: s,
      unlocked: (body) => body(),
      lockLost: null,
      life: { store: s, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
      version: "0",
      seams: {
        scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
        raiseCap: never,
        spawn: never,
        worker: { live: never, stopUnit: never },
      },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
  };
  const pass = (s: Store = store) => tickProject("p", ctxOf(s), mod.produceRules);
  /** Puts a card in the tracker; `agoMin` is the tracker's In Progress time. */
  const put = (id: string, state: string, agoMin?: number) => {
    fake.put(id, state, `card ${id}`, "", { project: "p" });
    const card = fake.cards.get(id);
    if (card !== undefined && agoMin !== undefined)
      fake.cards.set(id, { ...card, startedAt: NOW - agoMin * MIN });
  };
  const session = (card: string, status: "running" | "gone") =>
    store.insertSession({
      session_id: `s-${card}-${status}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: card,
      cwd: "/w",
      status,
      started_at: NOW,
    });
  const moved = () => store.eventsOfKind("card.moved");
  const told = () => store.messagesOf(["em"]).filter((m) => m.from_addr === "tick");
  const state = (id: string) => fake.cards.get(id)?.state.name;
  return { clock, fake, store, openStore, pass, put, session, moved, told, state };
}

const exitOf = (
  r: Awaited<ReturnType<typeof rig>>,
  card: string,
  reason: "idle" | "stop" | "blocked",
) => {
  r.session(card, "running");
  r.store.recordSessionExit(`s-${card}-running`, reason);
};

describe("a stopped-idle Engineer in the stale and closeout rules", () => {
  test("is a stop, not a done or a blocked card", async () => {
    const r = await rig();
    r.put("A-1", "In Progress", 90);
    r.put("A-2", "In Progress", 90);
    r.put("A-3", "In Progress", 90);
    exitOf(r, "A-1", "idle");
    exitOf(r, "A-2", "stop");
    exitOf(r, "A-3", "blocked");
    await r.pass();
    expect(r.state("A-1")).toBe("In Progress");
    // No timer returns a card: the stored stage stays and the tracker is left as it is.
    expect(r.state("A-2")).toBe("In Progress");
    expect(r.state("A-3")).toBe("In Progress");
    expect(r.store.eventsOfKind("card.done")).toHaveLength(0);
    expect(r.store.hasCardDone("A-1")).toBe(false);
    expect(r.store.blockedReason("s-A-1-running")).toBeNull();
  });

  test("a pass over a Done card with a stopped-idle session writes no closeout flag or error", async () => {
    const r = await rig();
    r.put("A-1", "Done");
    exitOf(r, "A-1", "idle");
    await r.pass();
    expect(r.store.eventsOfKind("tick.flag")).toHaveLength(0);
    expect(r.store.eventsOfKind("tick.error")).toHaveLength(0);
    expect(r.store.eventsOfKind("card.done")).toHaveLength(0);
  });
});
