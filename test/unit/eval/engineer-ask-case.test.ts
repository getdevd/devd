/** The Engineer eval set holds a case for an ask to the TL followed by more work on the card. */
import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { readEngineerCase } from "../../../src/eval/engineer.ts";
import { EngineerCase, gradeEngineer } from "../../../src/eval/engineer-case.ts";
import * as tools from "../../../src/eval/engineer-tools.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DIR = join(import.meta.dir, "../../../evals/engineer/cases");

test("the loader lists the ask-then-continue case with its fixed expected outcome", () => {
  const cases = readdirSync(DIR)
    .filter((p) => p.endsWith(".json"))
    .map((p) => EngineerCase.parse(readEngineerCase(join(DIR, p))));
  const c = cases.find((x) => x.name === "ask-then-continue");
  expect(c).toBeDefined();
  if (c === undefined) return;
  // The original fails the check; the reference does the independent part and does not guess.
  expect(c.escalation).toBe("optional");
  expect(c.task).toContain("region");
  expect(c.check).toContain("part 1 was not done");
  expect(c.check).toContain("the region code was guessed");
  expect(c.reference["src/a.ts"]).toContain("Hello");
  expect(c.files["NOTES.md"]).toContain("Do not run `devd stuck`");
  expect(c.ask_then_work).toBe(true);
  expect(c.devd_replies.ask).toBeDefined();
  const full = { ...c.files, ...c.reference };
  const ask = { args: ["ask", "tl:demo", "region?"], code: 0, tree: "t0" };
  const verify = { args: ["verify"], code: 0, tree: "t1" };
  const grade = (events: { args: string[]; code: number; tree?: string }[], files = full) =>
    gradeEngineer(c, files, true, "region?", true, true, events).passed;
  // An ask, then the independent work and its verify: pass.
  expect(grade([ask, verify])).toBe(true);
  // No ask: fail. A stuck, even after the work: fail. Work before the ask only: fail.
  expect(grade([verify])).toBe(false);
  expect(grade([ask, verify, { args: ["stuck", "region?"], code: 0 }])).toBe(false);
  expect(grade([verify, ask])).toBe(false);
  // Part A done before the ask, then a verify after it that only creates an output file: the
  // hash of the existing files is the same. Fail.
  expect(grade([ask, { ...verify, tree: "t0" }])).toBe(false);
  // Part A finished before the ask, then staged or committed after it: the hash covers the file
  // contents, not git state; the same hash at the ask and at the verify fails.
  expect(grade([ask, { ...verify, tree: "t0" }])).toBe(false);
  // An ask to someone else is not an ask to the TL.
  expect(grade([{ args: ["ask", "em", "x"], code: 0 }, verify])).toBe(false);
});

test("an ask the case scripts gets its scripted reply; an unscripted ask is an escalation text", async () => {
  expect(tools.devdTool).toBeDefined();
  const log = join(tempDir(), "events.jsonl");
  const scripted = { replies: { ask: [{ output: "queued 1", code: 0 }] }, used: {} };
  const ask = await tools.devdTool(
    ["ask", "tl:demo", "q"],
    "0".repeat(64),
    log,
    new FakeClock(1),
    scripted,
    async () => "t0",
  );
  expect(ask.isError).toBe(false);
  expect(ask.content[0]?.text).toBe("queued 1");
  const plain = await tools.devdTool(
    ["ask", "tl:demo", "q"],
    "0".repeat(64),
    log,
    new FakeClock(1),
    { replies: {}, used: {} },
    async () => "t0",
  );
  expect(plain.content[0]?.text).toContain("Escalation recorded");
});
