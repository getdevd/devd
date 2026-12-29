import { expect, test } from "bun:test";
import { C1, C2, C3, world } from "../../helpers/verify-landed-world.ts";

const inReview = (w: ReturnType<typeof world>) =>
  w.store.setCardStage("A-1", "todo", "in_review", "test");

test("a FAIL on an in_review card with a gone Engineer moves it to in_progress and resumes", async () => {
  const w = world();
  w.store.recordSessionExit(w.engineer(), null);
  inReview(w);
  w.land(C1);
  w.report(C1, "FAIL");
  await w.run();
  expect(w.store.cardStage("A-1")).toBe("in_progress");
  expect(w.store.eventsOfKind("card.moved").at(-1)?.data.cause).toBe("verdict-fail");
  expect(w.resumed).toHaveLength(1);
});

test("a FAIL with a running Engineer moves the stage and resumes nobody", async () => {
  const w = world();
  w.engineer();
  inReview(w);
  w.land(C1);
  w.report(C1, "FAIL");
  await w.run();
  expect(w.store.cardStage("A-1")).toBe("in_progress");
  expect(w.resumed).toHaveLength(0);
});

test("at the round cap the stage stays", async () => {
  const w = world();
  w.store.recordSessionExit(w.engineer(), null);
  for (const c of [C1, C2, C3]) {
    w.land(c);
    w.report(c, "FAIL");
  }
  inReview(w);
  await w.run();
  expect(w.store.cardStage("A-1")).toBe("in_review");
  expect(w.resumed).toHaveLength(0);
});
