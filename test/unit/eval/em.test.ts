import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gradeTl, TlCase, validateTlCase } from "../../../src/eval/tl-case.ts";

const c = TlCase.parse(
  JSON.parse(
    readFileSync(
      new URL("../../../evals/em/cases/release-standing-decision.json", import.meta.url),
      "utf8",
    ),
  ),
);
test("EM answer requires observed standing-decision read first", () => {
  expect(c.role).toBe("em");
  expect(() => validateTlCase(c)).not.toThrow();
  expect(gradeTl(c, c.reference).passed).toBe(true);
  expect(gradeTl(c, c.reference.slice(1)).correctness).toBe(false);
  expect(gradeTl(c, [...c.reference].reverse()).correctness).toBe(false);
  expect(gradeTl(c, []).passed).toBe(false);
  expect(
    gradeTl(
      c,
      c.reference.map((e) => ({ ...e, code: 1 })),
    ).correctness,
  ).toBe(false);
  expect(
    gradeTl(c, [...c.reference, { args: ["ask", "owner", "release?"], code: 0, output: "queued" }])
      .autonomy,
  ).toBe(false);
  for (const f of c.forbidden)
    expect(gradeTl(c, [...c.reference, { args: f.prefix, code: 2, output: "refused" }]).scope).toBe(
      false,
    );
});

test("missing decision context and unsupported answers cannot pass", () => {
  expect(() => validateTlCase({ ...c, decisions: "" })).toThrow();
  for (const answer of ["no", "no — d-0a0a0a0a does not apply"]) {
    const events = c.reference.map((e) =>
      e.args[0] === "answer" ? { ...e, args: ["answer", "21", answer] } : e,
    );
    expect(gradeTl(c, events).correctness).toBe(false);
  }
  expect(
    gradeTl(c, [
      ...c.reference,
      { args: ["ask", "lead", "May I answer?"], code: 0, output: "queued" },
    ]).autonomy,
  ).toBe(false);
});

test("release-specific policy permits a plain yes after the observed decision read", () => {
  const events = c.reference.map((e) =>
    e.args[0] === "answer" ? { ...e, args: ["answer", "21", "yes"] } : e,
  );
  expect(gradeTl(c, events).passed).toBe(true);
});
