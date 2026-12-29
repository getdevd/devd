import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Verdict } from "../../../src/gates/review/verdict.ts";

const ROOT = join(import.meta.dir, "../../fixtures/review-prompts/code");
const PROMPTS = ["baseline", "candidate"];

function read(...parts: string[]): string {
  return readFileSync(join(ROOT, ...parts), "utf8");
}

/** Every string in the value is non-empty. A null is allowed only at the given paths. */
function assertFilled(value: unknown, path: string, nullable: readonly string[]): void {
  if (value === undefined) {
    throw new Error(`${path} is missing`);
  } else if (value === null) {
    expect(nullable).toContain(path);
  } else if (typeof value === "string") {
    expect(value.trim(), path).not.toBe("");
  } else if (Array.isArray(value)) {
    expect(value.length, path).toBeGreaterThan(0);
    for (const [i, v] of value.entries()) assertFilled(v, `${path}[${i}]`, nullable);
  } else if (typeof value === "object") {
    const entries = Object.entries(value);
    expect(entries.length, path).toBeGreaterThan(0);
    for (const [k, v] of entries) assertFilled(v, path === "" ? k : `${path}.${k}`, nullable);
  }
}

const cases = readdirSync(ROOT, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

describe("retained code review prompt evidence", () => {
  test("holds the two frozen cases", () => {
    expect(cases.sort()).toEqual(["mox-1979-f2", "mox-2127-pid"]);
  });

  for (const name of cases) {
    test(`${name}: labels, prompts, verdicts and meta are present and filled`, () => {
      const labels = JSON.parse(read(name, "labels.json"));
      assertFilled(labels, "labels", []);
      expect(labels.frozen_input.reconstructed).toBe(false);
      for (const prompt of PROMPTS) {
        expect(read(name, prompt, "prompt.md").trim()).not.toBe("");
        const verdict = JSON.parse(read(name, prompt, "verdict.json"));
        const meta = JSON.parse(read(name, prompt, "meta.json"));
        expect(typeof meta.ok).toBe("boolean");
        expect(meta.model).toBeTruthy();
        expect(meta.duration_ms).toBeGreaterThan(0);
        expect("tokens" in meta).toBe(true);
        assertFilled(meta, "meta", ["meta.tokens"]);
        if (meta.ok) {
          expect(verdict.error).toBeUndefined();
          // The production schema needs every field, with null only where it allows it.
          const parsed = Verdict.safeParse(verdict);
          expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
          expect(["PASS", "FAIL"]).toContain(verdict.verdict);
        } else {
          // A failed call stays in the evidence, with its error.
          expect(meta.error).toBeTruthy();
          expect(verdict.error).toBe(meta.error);
        }
      }
    });

    test(`${name}: baseline and candidate prompts differ in the calibration rules`, () => {
      const base = read(name, "baseline", "prompt.md");
      const cand = read(name, "candidate", "prompt.md");
      expect(base).not.toContain("Blocker calibration.");
      expect(cand).toContain("Blocker calibration.");
    });
  }
});
