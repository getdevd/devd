import { expect, test } from "bun:test";
import {
  FIX_ROUND_CAP,
  HARD_CAP,
  RAISE_STEP,
  REBASE_REVIEW_CAP,
} from "../../../src/gates/review/gate.ts";

test("the review gate exports the cap constants it documents", () => {
  expect([FIX_ROUND_CAP, REBASE_REVIEW_CAP, RAISE_STEP, HARD_CAP]).toEqual([9, 10, 3, 30]);
});
