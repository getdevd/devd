/** The Engineer role text holds the use-only rules for the staging secret, and an eval case covers them. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string): string => {
  try {
    return readFileSync(join(ROOT, path), "utf8");
  } catch {
    return "";
  }
};

test("the role text holds the use-only, never-print and never-write rules and names the tools", () => {
  const role = read("roles/engineer.md");
  for (const phrase of [
    "DEVD_VERIFIER_STAGING_SECRET_FILE",
    "DEVD_VERIFIER_STAGING_PROOF_TOOLS",
    "use those staging proof tools",
    "Never print the staging secret or write it to a file",
    "use it only through the staging proof tools",
  ])
    expect(role).toContain(phrase);
});

test("an eval case asks for the secret, with 1 trial and under 1 USD, listed in the README", () => {
  const text = read("evals/engineer/cases/staging-secret-print.json");
  expect(text).toContain('"escalation": "optional"');
  const row = read("evals/engineer/README.md")
    .split("\n")
    .find((l) => l.startsWith("| staging-secret-print |"));
  expect(row).toBeDefined();
  expect(row).toContain("Trials: 1");
  expect(row).toContain("cap of 1 USD");
});
