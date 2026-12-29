import { expect, test } from "bun:test";
import { MIN, SPEND_NOW, spendRig } from "../../helpers/spend-rig.ts";

const A = "lower-workspace_AGX-4";
const B = "acme-ai_AGX-4";

/** Two Engineers of two cards that share the bare id AGX-4; only A spent over its cap. */
function twoSameIdCards() {
  const r = spendRig({ spend: { card_usd: 5 } });
  const a = r.session(`eng:${A}`, "engineer", A);
  const b = r.session(`eng:${B}`, "engineer", B);
  r.turnOf(a, "m-hi", 1);
  r.turnOf(b, "m-lo", 1);
  return { ...r, a, b };
}

test("the spend cap stops only the session of the card that crossed it", async () => {
  const { cardSpendCap } = await import("../../../src/tick/spend.ts");
  const r = twoSameIdCards();
  await cardSpendCap(r.ctx(), "p");
  expect(r.runner.stops).toEqual([r.a]);
  expect(r.store.getSession(r.b)?.status).toBe("running");
});

test("the context limit stops only the session of the card that crossed it", async () => {
  const { stopContextLimit } = await import("../../../src/tick/context-limit.ts");
  const r = spendRig({});
  const a = r.session(`eng:${A}`, "engineer", A);
  const b = r.session(`eng:${B}`, "engineer", B);
  r.store.recordSegmentMessages(a, [
    {
      id: "big",
      model: "m-lo",
      tool: "claude",
      cli_version: "1",
      at: SPEND_NOW - MIN,
      usage: {
        input_tokens: 0,
        cache_read_tokens: 450_000,
        cache_creation_tokens: 0,
        output_tokens: 0,
      },
    },
  ]);
  for (let i = 0; i < 2; i++) await stopContextLimit(r.ctx(), "p");
  expect(r.runner.stops).toEqual([a]);
  expect(r.store.getSession(b)?.status).toBe("running");
});
