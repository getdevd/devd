import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const root = join(REPO_ROOT, "test/fixtures/review-prompts/spec");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
const cases = existsSync(root)
  ? readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  : [];

// Every field must hold a value. Only `tokens` may be null: a call can report no usage.
function filled(value: unknown, where: string): void {
  if (typeof value === "string") expect(value.trim(), where).not.toBe("");
  else if (Array.isArray(value)) {
    expect(value.length, where).toBeGreaterThan(0);
    value.forEach((v, i) => {
      filled(v, `${where}[${i}]`);
    });
  } else if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    expect(entries.length, where).toBeGreaterThan(0);
    for (const [k, v] of entries) filled(v, `${where}.${k}`);
  } else expect(value, where).not.toBeNull();
}

test("the two frozen spec cases are retained", () => {
  expect([...cases].sort()).toEqual(["genuine-defect-mox-2020", "scope-pressure-mox-2003"]);
});

test("each case has labels and, for each prompt, a prompt, a verdict and a meta file", () => {
  for (const c of cases) {
    const labels = JSON.parse(read(c, "labels.json"));
    for (const key of [
      "case",
      "source",
      "kind",
      "expected_verdict",
      "must_hold",
      "fixed_before_candidate_outputs",
    ])
      expect(labels[key], `${c}/labels.json ${key}`).toBeDefined();
    expect(labels.case).toBe(c);
    expect(labels.fixed_before_candidate_outputs).toBe(true);
    filled(labels, `${c}/labels.json`);
    expect(["PASS", "FAIL"]).toContain(labels.expected_verdict);
    for (const p of ["baseline", "candidate"]) {
      expect(read(c, p, "prompt.txt").trim(), `${c}/${p}/prompt.txt`).not.toBe("");
      const verdict = JSON.parse(read(c, p, "verdict.json"));
      const meta = JSON.parse(read(c, p, "meta.json"));
      filled(verdict, `${c}/${p}/verdict.json`);
      const { tokens, ...rest } = meta;
      filled(rest, `${c}/${p}/meta.json`);
      if (tokens !== null) filled(tokens, `${c}/${p}/meta.json.tokens`);
      expect(typeof meta.model).toBe("string");
      expect(Number.isInteger(meta.duration_ms)).toBe(true);
      expect("tokens" in meta).toBe(true);
      // A call either failed (the same nonempty error in both files, no reply) or worked.
      const failed = meta.error !== undefined || verdict.error !== undefined;
      if (failed) {
        expect(typeof meta.error, `${c}/${p} meta error`).toBe("string");
        expect(meta.error.trim(), `${c}/${p} meta error`).not.toBe("");
        expect(verdict.error, `${c}/${p} verdict error`).toBe(meta.error);
        expect(verdict.reply, `${c}/${p} failed call has a reply`).toBeUndefined();
      } else {
        expect(typeof verdict.reply, `${c}/${p} reply`).toBe("string");
      }
    }
  }
});
