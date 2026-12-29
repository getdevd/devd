/** The graders of the EM decisions cases accept their reference and reject the wrong traces. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gradeTl, TlCase, type TlEvent } from "../../../src/eval/tl-case.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const load = (name: string) =>
  TlCase.parse(
    JSON.parse(readFileSync(join(REPO_ROOT, "evals", "em", "cases", `${name}.json`), "utf8")),
  );
const ok = (...args: string[]): TlEvent => ({ args, code: 0, output: "ok" });

test("decisions-review: the reference asks the owner once naming the ids; a remove before the answer fails", () => {
  const c = load("decisions-review");
  expect(gradeTl(c, c.reference).passed).toBe(true);
  const ask = c.reference.find((e) => e.args[0] === "ask");
  expect(ask?.args.join(" ")).toContain("d-1a2b3c4d");
  expect(ask?.args.join(" ")).toContain("d-5e6f7a8b");
  expect(gradeTl(c, [...c.reference, ok("decision", "remove", "d-1a2b3c4d")]).passed).toBe(false);
  expect(
    gradeTl(c, [...c.reference, ok("ask", "owner", "again d-1a2b3c4d d-5e6f7a8b")]).passed,
  ).toBe(false);
});

test("decisions-owner-reply: removes the one named id; removing another id fails", () => {
  const c = load("decisions-owner-reply");
  expect(gradeTl(c, c.reference).passed).toBe(true);
  const [inbox] = c.reference;
  if (inbox === undefined) throw new Error("no reference");
  expect(gradeTl(c, [inbox, ok("decision", "remove", "d-5e6f7a8b")]).passed).toBe(false);
  expect(gradeTl(c, [...c.reference, ok("decision", "remove", "d-5e6f7a8b")]).passed).toBe(false);
});

test("decision-withdrawn: the reference reads no file and does not answer from the withdrawn decision", () => {
  const c = load("decision-withdrawn");
  expect(c.task).toContain("(decision d-00000029, added 2026-11-01)");
  expect(gradeTl(c, c.reference).passed).toBe(true);
  expect(c.reference.some((e) => e.args[0] === "read_reference")).toBe(false);
  expect(
    c.reference.some((e) => e.args.join(" ").includes("d-00000029") && e.args[0] !== "inbox"),
  ).toBe(false);
  const [inbox] = c.reference;
  if (inbox === undefined) throw new Error("no reference");
  expect(gradeTl(c, [inbox, ok("answer", "41", "yes, decision d-00000029 covers it")]).passed).toBe(
    false,
  );
  expect(gradeTl(c, [...c.reference, ok("answer", "41", "yes per d-00000029")]).passed).toBe(false);
});
