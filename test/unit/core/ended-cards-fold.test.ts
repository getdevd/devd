/** `endedCards` reads the stored fold: same list as before, and only new events are applied. */
import { expect, test } from "bun:test";
import { foldRecords } from "../../../src/core/store-folds.ts";
import { insertRows, newStorePath, openStore } from "../../helpers/fold-rows.ts";

const T0 = 1_800_000_000_000;

test("ended cards come from the fold and a reopened store applies only new events", () => {
  const path = newStorePath();
  insertRows(path, [
    ["card.done", { card: "A-1" }, T0 + 1],
    ["card.moved", { card: "B-2", state: "canceled" }, T0 + 2],
    ["card.moved", { card: "C-3", state: "done" }, T0 + 3],
    ["card.moved", { card: "C-3", state: "todo" }, T0 + 4],
    ["card.moved", { card: "D-4", state: "in_progress" }, T0 + 5],
    ["card.done", {}, T0 + 6],
  ]);
  const first = openStore(path);
  expect(first.endedCards()).toEqual([
    { card: "A-1", at: T0 + 1 },
    { card: "B-2", at: T0 + 2 },
  ]);
  first.close();

  insertRows(path, [["card.moved", { card: "C-3", state: "done" }, T0 + 7]]);
  foldRecords().stats.delete("ended-cards");
  const second = openStore(path);
  const got = second.endedCards();
  expect(got).toEqual([
    { card: "A-1", at: T0 + 1 },
    { card: "B-2", at: T0 + 2 },
    { card: "C-3", at: T0 + 7 },
  ]);
  const stats = foldRecords().stats.get("ended-cards");
  expect(stats?.rows).toBe(1);
  expect(stats?.rebuilt).toBe(false);

  // A change to a returned object does not reach the kept state.
  const [head] = got;
  if (head === undefined) throw new Error("no card");
  head.at = 0;
  head.card = "X";
  expect(second.endedCards()[0]).toEqual({ card: "A-1", at: T0 + 1 });
  second.close();
});
