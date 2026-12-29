/**
 * Each stored fold against the code it replaced: 2,000 generated events of its kinds with
 * other rows between, folded at once, folded in 7 random chunks by a new store each time, and
 * read by today's code (test/helpers/fold-cases.ts) give the same result. The chunks with a
 * process each are in test/integration/core/fold-chunks.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { FOLD_CASES, foldCaseEvents } from "../../helpers/fold-cases.ts";
import { foldInChunks, insertRows, newStorePath, openStore, rng } from "../../helpers/fold-rows.ts";

const CHUNKS = 7;

describe("each fold gives today's result at once and in chunks", () => {
  for (const [i, c] of FOLD_CASES.entries()) {
    test(c.def.name, () => {
      const r = rng(1_000 + i);
      const rows = foldCaseEvents(c, r);
      const whole = newStorePath();
      insertRows(whole, rows);
      const chunked = newStorePath();
      foldInChunks(chunked, c.def, rows, CHUNKS, r);

      const ref = openStore(whole);
      const want = c.old(ref);
      ref.close();
      const atOnce = openStore(whole);
      const gotAtOnce = c.neu(atOnce);
      atOnce.close();
      const inChunks = openStore(chunked);
      const gotInChunks = c.neu(inChunks);
      inChunks.close();
      expect(gotAtOnce).toEqual(want);
      expect(gotInChunks).toEqual(want);
    });
  }

  test("every fold has a case", async () => {
    const { ALL_FOLDS } = await import("../../../src/core/folds/all.ts");
    expect(FOLD_CASES.map((c) => c.def.name).sort()).toEqual(ALL_FOLDS.map((f) => f.name).sort());
  });
});
