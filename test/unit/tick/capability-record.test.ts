import { describe, expect, test } from "bun:test";
import { recordOf } from "../../../src/machines/capabilities.ts";
import { capabilityPass } from "../../../src/tick/capabilities.ts";
import { world } from "../../helpers/verify-landed-world.ts";

const MIN = 60_000;
type Value = "true" | "false" | "unknown";

function setup() {
  const w = world();
  Object.assign(w.ctx.config, {
    machines: { hq: { slots: 4 }, w1: { slots: 4 } },
    projects: {
      p: { repo: "/r", connection: "c", verifier_staging: { project: "x" } },
      q: { repo: "/r", connection: "c" },
    },
  });
  const calls: { machine: string; keys: string[] }[] = [];
  const answers: Record<string, Record<string, Value>> = {
    hq: { "p/staging-signin": "true" },
    w1: { "p/staging-signin": "false" },
  };
  Object.assign(w.ctx.seams, {
    capabilityRun: async (machine: string, items: readonly { key: string }[]) => {
      calls.push({ machine, keys: items.map((i) => i.key) });
      const out: Record<string, Value> = {};
      for (const i of items) out[i.key] = answers[machine]?.[i.key] ?? "true";
      return out;
    },
  });
  const events = () => w.store.eventsOfKind("machine.capabilities");
  return { w, calls, answers, events };
}

describe("capability record", () => {
  test("one pass stores an event per machine; more passes in the hour store none", async () => {
    const { w, calls, events } = setup();
    await capabilityPass(w.ctx);
    expect(
      events()
        .map((e) => e.data.machine)
        .sort(),
    ).toEqual(["hq", "w1"]);
    const hq = recordOf(events().find((e) => e.data.machine === "hq")?.data ?? {});
    const w1 = recordOf(events().find((e) => e.data.machine === "w1")?.data ?? {});
    expect(hq.projects.p?.["staging-signin"]).toBe("true");
    expect(w1.projects.p?.["staging-signin"]).toBe("false");
    // The project without verifier_staging has no sign-in, and no check ran for it.
    expect(hq.projects.q?.["staging-signin"]).toBe("false");
    const before = calls.length;
    for (let i = 0; i < 10; i++) {
      w.clock.advance(MIN);
      await capabilityPass(w.ctx);
    }
    expect(calls.length).toBe(before);
    expect(events()).toHaveLength(2);
  });

  test("after 61 minutes a changed result on w1 gives one run per machine and one event", async () => {
    const { w, calls, answers, events } = setup();
    await capabilityPass(w.ctx);
    calls.length = 0;
    w.clock.advance(61 * MIN);
    answers.w1 = { "p/staging-signin": "true" };
    await capabilityPass(w.ctx);
    expect(calls.map((c) => c.machine).sort()).toEqual(["hq", "w1"]);
    expect(events()).toHaveLength(3);
    expect(events().at(-1)?.data.machine).toBe("w1");
  });

  test("a worker that starts is checked on the next pass", async () => {
    const { w, calls } = setup();
    w.store.setMachinePower({
      machine: "w1",
      state: "stopped",
      changed_at: w.clock.now(),
      idle_polls: 0,
    });
    await capabilityPass(w.ctx);
    expect(calls.map((c) => c.machine)).toEqual(["hq"]);
    w.clock.advance(MIN);
    w.store.setMachinePower({
      machine: "w1",
      state: "running",
      changed_at: w.clock.now(),
      idle_polls: 0,
    });
    calls.length = 0;
    await capabilityPass(w.ctx);
    expect(calls.map((c) => c.machine)).toEqual(["w1"]);
  });

  test("a check that cannot run is stored as unknown", async () => {
    const { w } = setup();
    Object.assign(w.ctx.seams, {
      capabilityRun: async () => {
        throw new Error("no answer");
      },
    });
    await capabilityPass(w.ctx);
    const e = w.store.eventsOfKind("machine.capabilities").find((x) => x.data.machine === "w1");
    expect(recordOf(e?.data ?? {}).projects.p?.["staging-signin"]).toBe("unknown");
    expect(recordOf(e?.data ?? {}).values.browser).toBe("unknown");
  });
});
