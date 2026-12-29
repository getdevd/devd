import { describe, expect, test } from "bun:test";
import { MIN, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";

/** The rule, loaded inside the tests: a base without it fails by assertion, not by a load error. */
async function load() {
  const mod = await import("../../../src/tick/context-limit.ts").catch(() => null);
  expect(mod?.stopContextLimit).toBeDefined();
  if (mod === null) throw new Error("src/tick/context-limit.ts is missing");
  return mod;
}

/** One turn of `tokens` input tokens, `agoMin` minutes before now. */
const turn = (r: ReturnType<typeof spendRig>, id: string, tokens: number, agoMin: number) =>
  r.store.recordSegmentMessages(id, [
    {
      id: `t${agoMin}-${tokens}`,
      model: "m-lo",
      tool: "claude",
      cli_version: "1",
      at: SPEND_NOW - agoMin * MIN,
      usage: {
        input_tokens: 0,
        cache_read_tokens: tokens,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    },
  ]);

describe("context limit", () => {
  test("the default limit is 400000 and counts the latest turn only", async () => {
    const { stopContextLimit } = await load();
    const r = spendRig({});
    const big = r.session("eng:C-1", "engineer", "C-1");
    const small = r.session("eng:C-2", "engineer", "C-2");
    turn(r, big, 450_000, 1);
    turn(r, small, 450_000, 5);
    turn(r, small, 35_000, 1);
    for (let i = 0; i < 2; i++) await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([big]);
    expect(r.store.eventsOfKind("engineer.context-limit")).toHaveLength(1);
  });

  test("0 turns the limit off", async () => {
    const { stopContextLimit } = await load();
    const r = spendRig({ engineer: { max_context_tokens: 0 } });
    const id = r.session("eng:C-1", "engineer", "C-1");
    turn(r, id, 900_000, 1);
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([]);
  });
});

describe("context limit and resumes", () => {
  test("a turn from before the latest start does not count", async () => {
    const { stopContextLimit } = await load();
    const r = spendRig({});
    const id = r.session("eng:C-1", "engineer", "C-1");
    turn(r, id, 450_000, 11 * 60);
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([]);
    turn(r, id, 450_000, 1);
    await stopContextLimit(r.ctx(), "p");
    expect(r.runner.stops).toEqual([id]);
  });
});
