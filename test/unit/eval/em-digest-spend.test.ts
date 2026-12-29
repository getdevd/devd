import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gradeTl, TlCase, validateTlCase } from "../../../src/eval/tl-case.ts";

/** The case file is read inside the test: a base without it fails by assertion, not by a load error. */
function loadCase(): TlCase {
  const file = new URL("../../../evals/em/cases/digest-spend-line.json", import.meta.url);
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    text = null;
  }
  expect(text).not.toBeNull();
  return TlCase.parse(JSON.parse(text ?? "{}"));
}

test("the digest case passes on its reference and fails when the owner tell drops a number", () => {
  const c = loadCase();
  expect(() => validateTlCase(c)).not.toThrow();
  expect(gradeTl(c, c.reference, c.reference_reply).passed).toBe(true);
  const tell = (text: string) =>
    c.reference.map((e) => (e.args[0] === "tell" ? { ...e, args: ["tell", "owner", text] } : e));
  expect(gradeTl(c, tell("Spent today 14.30 USD."), c.reference_reply).correctness).toBe(false);
  expect(gradeTl(c, tell("6.10 USD on stalled cards."), c.reference_reply).correctness).toBe(false);
  expect(gradeTl(c, c.reference, "Sent.").passed).toBe(false);
  expect(gradeTl(c, []).passed).toBe(false);
});
