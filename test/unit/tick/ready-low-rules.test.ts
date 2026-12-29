import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];

describe("produceRules ready-low wake", () => {
  async function run(parkAll: boolean): Promise<string[]> {
    const mod = await import("../../../src/tick/rules.ts").catch(() => null);
    expect(mod?.produceRules).toBeDefined();
    if (!mod) throw new Error("rules module missing");
    const dir = tempDir();
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const fake = new FakeTracker(STATES);
    passReadyCards(store, fake, "Todo");
    const { factory } = fakeFactory({ c: fake });
    const config: Config = {
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r", connection: "c" } },
      machines: {
        hq: { slots: 4 },
        w1: { slots: 6, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
      },
    };
    store.insertSession({
      session_id: "tl",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    store.setIdleSince("tl", clock.now() - 120_000);
    if (parkAll) {
      for (const id of ["A-1", "A-3", "A-4", "A-5", "A-6"]) {
        fake.put(id, "Todo");
        recordPark(store, { card: id, project: "p", reason: "owner hold", by: "tl", until: null });
      }
    } else fake.put("A-1", "Todo");
    fake.put("A-2", "Backlog", undefined, GROOMED);
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
    const told: string[] = [];
    const ctx: TickCtx = {
      config,
      env: { K: "k" },
      tracker: factory,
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
        told.push(String(argv[2]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    const scan = async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" });
    await tickProject("p", { ...ctx, seams: { ...ctx.seams, scan } }, mod.produceRules);
    return [...told, ...messagesOfKind(store, "ready-low").map((m) => m.text)];
  }

  test("a ready card with no Engineer does not hide the ready-low message", async () => {
    const told = await run(false);
    expect(told.some((t) => t.includes("A-1 is ready with no Engineer"))).toBe(true);
    expect(told.some((t) => t.startsWith("devd tick: ready-low: 1 ready, floor 5."))).toBe(true);
  });

  test("parked ready cards do not count towards the ready floor", async () => {
    const told = await run(true);
    expect(told).toContain(
      'devd tick: ready-low: 0 ready, floor 5. Groom in this order: A-2. Park each one that must wait, with the reason, so the tick stops naming it: devd card park <card> --reason "<why>".',
    );
  });
});
