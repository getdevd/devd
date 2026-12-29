/** A full tick pass closes old stall blockers from the stored stage and sessions. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { type FlagWritten, newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];

describe("a tick pass closes old stall blockers", () => {
  test("outside-focus, Done and Canceled close; a stalled Engineer and another cause stay", async () => {
    const mod = await import("../../../src/tick/stuck.ts").catch(() => null);
    expect(mod?.idleWork).toBeDefined();
    if (!mod?.idleWork) throw new Error("idleWork missing");
    const idleWork = mod.idleWork;
    const dir = tempDir();
    const clock = new FakeClock(START);
    const fake = new FakeTracker(STATES);
    fake.projectList = [{ id: "pid", name: "p", url: "u" }];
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
      projects: { p: { repo: "/r", connection: "c", focus_epic: "A-1000" } },
    };
    const o = Store.open(join(dir, "devd.db"), clock);
    if (!o.ok) throw new Error(o.error.kind);
    const store = o.value;
    const put = (id: string, state: string, parent?: string) =>
      fake.put(id, state, `card ${id}`, "", {
        project: "p",
        projectId: "pid",
        ...(parent === undefined ? {} : { parent }),
      });
    const stall = (card: string, cause = "stall") =>
      openBlocker(store, {
        card,
        project: "p",
        cause,
        detail: "d",
        remedy: { kind: "none" },
        check: { kind: "holder-answer" },
      });
    const started = (card: string, to: "in_progress" | "done" | "canceled" = "in_progress") => {
      store.setCardStage(card, "todo", "in_progress", "test");
      if (to !== "in_progress") store.setCardStage(card, "in_progress", to, "test");
    };
    const outside = Array.from({ length: 60 }, (_, i) => `A-${100 + i}`);
    for (const c of outside) {
      put(c, "In Progress");
      started(c);
      stall(c);
    }
    put("A-1", "Done");
    started("A-1", "done");
    stall("A-1");
    put("A-2", "Canceled");
    started("A-2", "canceled");
    stall("A-2");
    put("A-3", "In Progress", "A-1000");
    started("A-3");
    stall("A-3");
    store.insertSession({
      session_id: "s-3",
      name: "eng:A-3",
      role: "engineer",
      card_id: "A-3",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "s-3",
      cwd: "/w",
      status: "running",
      started_at: START - 4 * 3_600_000,
    });
    put("A-5", "In Progress");
    started("A-5");
    stall("A-5");
    store.insertSession({
      session_id: "s-5",
      name: "eng:A-5",
      role: "engineer",
      card_id: "A-5",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "s-5",
      cwd: "/w",
      status: "running",
      started_at: START - 4 * 3_600_000,
    });
    put("A-4", "In Progress");
    started("A-4");
    stall("A-4", "verifier-config-gap");
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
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
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    await tickProject("p", ctx, async (project, c) => {
      const flags: FlagWritten[] = [];
      await idleWork(c, project, flags);
      return flags;
    });
    expect(
      store
        .listBlockers()
        .map((b) => `${b.card}:${b.cause}`)
        .sort(),
    ).toEqual(["A-3:stall", "A-4:verifier-config-gap", "A-5:stall"]);
    const facts = new Map(
      store.eventsOfKind("blocker.closed").map((e) => [String(e.data.card), String(e.data.fact)]),
    );
    expect(facts.size).toBe(62);
    expect(facts.get("A-1")).toBe("card is Done");
    expect(facts.get("A-2")).toBe("card is Canceled");
    for (const c of outside) expect(facts.get(c)).toBe("outside the focus list");
  });
});
