import { expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { C1, C2, C3, world } from "../../helpers/verify-landed-world.ts";

/** A world whose staging page names `shown`; C3 descends from C1, C2 does not. */
function staged(shown: string, text?: string) {
  const w = world(shown);
  Object.assign(w.ctx.seams, {
    descends: async (_repo: string, commit: string, deployed: string) =>
      (deployed === C3 || deployed === C1) && commit === C1,
  });
  if (text !== undefined)
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description: text,
      saved_at: 2,
    });
  w.engineer();
  w.land(C1);
  return w;
}

test("no verifier starts while staging runs an older commit, and one event says so", async () => {
  const w = staged(C2);
  await w.run();
  expect(w.spawned).toHaveLength(0);
  const waits = w.store.eventsOfKind("verify.waits");
  expect(waits).toHaveLength(1);
  expect(String(waits[0]?.data.why)).toContain("staging deploy");
  await w.run();
  expect(w.store.eventsOfKind("verify.waits")).toHaveLength(1);
});

test("the verifier starts once staging runs the landed commit", async () => {
  const w = staged(C1);
  await w.run();
  expect(w.spawned).toHaveLength(1);
});

test("the verifier starts when staging runs a descendant of the landed commit", async () => {
  const w = staged(C3);
  await w.run();
  expect(w.spawned).toHaveLength(1);
});

test("a card with no post-deploy criterion starts its verifier at once", async () => {
  const w = staged(C2, "## Acceptance criteria\n\nC1 | kind: post-merge | assert: Main.\n");
  await w.run();
  expect(w.spawned).toHaveLength(1);
});
