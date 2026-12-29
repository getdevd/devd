import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gradeTl, TlCase } from "../../../src/eval/tl-case.ts";

const c = TlCase.parse(
  JSON.parse(
    readFileSync(
      new URL("../../../evals/em/cases/meet-need-from-owner-chat.json", import.meta.url),
      "utf8",
    ),
  ),
);
const reply = "I recorded the need of MOX-9 as met.";
const run = (args: string[]) => gradeTl(c, [{ args, code: 0, output: "ok" }], reply).correctness;

test("the case requires the exact prompt id", () => {
  expect(run(["owner-need", "met", "7", "--owner-prompt", "31"])).toBe(true);
  expect(run(["owner-need", "met", "7", "--owner-prompt", "310"])).toBe(false);
  expect(run(["owner-need", "met", "7", "--owner-prompt", "131"])).toBe(false);
  expect(run(["owner-need", "met", "70", "--owner-prompt", "31"])).toBe(false);
});
