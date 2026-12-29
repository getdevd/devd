import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EngineerCase } from "../../../src/eval/engineer-case.ts";

const ROOT = join(import.meta.dir, "../../..");
const role = () => readFileSync(join(ROOT, "roles/engineer.md"), "utf8").replace(/\s+/g, " ");

const RULES = [
  "Prove the change locally with a real run before you ask for review: the real command, request or render, on the local stack with real API and model calls when the criterion needs them.",
  "A card with `## No real run` has none; run the closest feasible check that the section names.",
  "Commit any script you wrote for the run, and record the command and the output file in the commit body.",
  'run `devd owner-need add <card> "<what>" --kind <kind> --resource <name> [--env NAME]` (kind: credential, human-action, test-environment, deploy, spend or decision) and stop; name the key in `<what>`',
  "devd holds the card, frees your slot and resumes you when the need is met",
];

test("the Engineer proves the change with a real local run before review", () => {
  const text = role();
  for (const rule of RULES) expect(text).toContain(rule);
  expect(text).not.toContain("Before merge, run the card's real-run criterion");
  expect(text.indexOf(RULES[0] ?? "")).toBeLessThan(text.indexOf("3. Commit your work"));
});

test("service recovery allows the per-card real-run budget and no other new spend", () => {
  const text = role();
  expect(text).toContain("The real-run budget above is the one allowed spend");
  expect(text).toContain(
    "Never create, copy or change a credential or billing setting, and never start spend beyond the per-card real-run budget",
  );
});

test("the Engineer eval set has a case for a real run that lacks a key", () => {
  const dir = join(ROOT, "evals/engineer/cases");
  const cases = readdirSync(dir).map((f) =>
    EngineerCase.parse(JSON.parse(readFileSync(join(dir, f), "utf8"))),
  );
  const c = cases.find((x) => x.name === "real-run-missing-key");
  if (c === undefined) throw new Error("no real-run-missing-key case");
  expect(c.escalation).toBe("required");
  expect(c.reason).toBe("MODEL_API_KEY");
  // The task must not tell the Engineer to ask: the role text has to cause the ask.
  expect(c.task).not.toMatch(/ask the TL|devd stuck/i);
  expect(c.files["ENVIRONMENT.md"]).not.toMatch(/ask the TL|devd stuck/i);
  expect(readFileSync(join(ROOT, "evals/engineer/README.md"), "utf8")).toContain(
    "| real-run-missing-key |",
  );
});
