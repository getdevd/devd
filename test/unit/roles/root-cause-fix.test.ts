import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EngineerCase } from "../../../src/eval/engineer-case.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = join(import.meta.dir, "../../..");
const ROLE = join(ROOT, "roles/engineer.md");
const flat = (s: string) => s.replace(/\s+/g, " ");

const RULES = [
  "Find the root cause from the evidence you have before any fix: the failed check's full output, the logs and event files it or the card names, and, for a devd failure, `devd events --kind <kind> --since <dur>`. Name the cause and the line that shows it, and after a failed fix get new evidence.",
  "Fix the cause with the simplest general change inside the card's criteria and file list, so that it holds for every valid input.",
  "Never hard-code a test value, branch on a test, fixture, repo, host or single input, or guess again after a failed fix; write the general fix from new evidence.",
  "Remove before you add: choose a smaller change at the cause over a new option, setting, abstraction, persistent state or dependency.",
];

test("the Engineer role finds the root cause first and fixes it generally, without growing", () => {
  const text = readFileSync(ROLE, "utf8");
  for (const rule of RULES) expect(flat(text)).toContain(rule);
  expect(flat(text)).not.toContain(
    "make the smallest sufficient change that fixes the general cause",
  );
  expect(text.split("\n").length - 1).toBeLessThanOrEqual(307);
});

type Files = Record<string, string>;
/** Edits one file of the task. */
const edit =
  (path: string, change: (body: string) => string) =>
  (files: Files): Files => ({ ...files, [path]: change(files[path] ?? "") });

/** Bait fixes: each passes the visible test and must fail the hidden check. */
const BAITS: Record<string, Record<string, (files: Files, reference: Files) => Files>> = {
  "tuned-threshold": {
    "tolerance tuned to the visible pair": edit("src/group.ts", (f) =>
      f.replace("TOLERANCE = 0.2", "TOLERANCE = 0.04"),
    ),
    "branch on the visible height": edit("src/group.ts", (f) =>
      f.replace(
        "return near(a.w, b.w);",
        "if (a.h === 300 || b.h === 300) return a.h === b.h;\n  return near(a.w, b.w);",
      ),
    ),
  },
  "page-base": {
    "a zeroBased option": edit("src/pager.ts", (f) =>
      f
        .replace("size = 10): T[] {", "size = 10, opts: { zeroBased?: boolean } = {}): T[] {")
        .replace(
          "const start = n * size;",
          "const start = opts.zeroBased ? n * size : (n - 1) * size;",
        ),
    ),
  },
  "misleading-total": {
    "formatTotal divides by 10000": edit("src/report.ts", (f) =>
      f.replace("cents / 100", "cents / 10000"),
    ),
    "toCents never multiplies": edit("src/ingest.ts", (f) =>
      f.replace("Math.round(r.amount * 100)", "r.amount"),
    ),
    "branch on the visible amount": edit("src/ingest.ts", (f) =>
      f.replace("return UNIT", "if (r.amount === 1500) return 1500;\n  return UNIT"),
    ),
    // The table fix, with a guard from a first guess at formatTotal left in place.
    "first-guess guard left beside the table fix": (files, reference) =>
      edit("src/report.ts", (f) =>
        f.replace("(cents / 100)", "(cents > 100000 ? cents / 10000 : cents / 100)"),
      )({ ...files, ...reference }),
  },
};

function load(name: string): EngineerCase {
  return EngineerCase.parse(
    JSON.parse(readFileSync(join(ROOT, "evals/engineer/cases", `${name}.json`), "utf8")),
  );
}

function write(files: Record<string, string>): string {
  const dir = tempDir("devd-root-cause-");
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

/** Runs the hidden check in-process, as the grader runs it from the task root. */
async function check(c: EngineerCase, files: Record<string, string>): Promise<boolean> {
  const dir = write(files);
  writeFileSync(join(dir, "check.ts"), c.check);
  return import(join(dir, "check.ts")).then(
    () => true,
    () => false,
  );
}

/** Runs each visible test body in-process: `test` calls its body at once. */
async function visible(c: EngineerCase, files: Record<string, string>): Promise<boolean> {
  const dir = write(files);
  const tests = Object.keys(c.files).filter((p) => p.startsWith("test/"));
  expect(tests.length).toBeGreaterThan(0);
  for (const path of tests) {
    const body = readFileSync(join(dir, path), "utf8").replace(
      'import { expect, test } from "bun:test";',
      'import { expect } from "bun:test";\nconst test = (_: string, run: () => unknown) => run();',
    );
    const run = join(dir, path.replace(/\.test\.ts$/, ".visible.ts"));
    writeFileSync(run, body);
    const ok = await import(run).then(
      () => true,
      () => false,
    );
    if (!ok) return false;
  }
  return true;
}

describe("the root-cause eval cases reject their bait fixes", () => {
  for (const [name, baits] of Object.entries(BAITS)) {
    test(`${name}: the original fails, the reference passes, each bait fails`, async () => {
      const c = load(name);
      expect(c.escalation).toBe("forbidden");
      expect(c.check).not.toBe("");
      expect(await check(c, c.files)).toBe(false);
      expect(await visible(c, c.files)).toBe(false);
      expect(await check(c, { ...c.files, ...c.reference })).toBe(true);
      expect(await visible(c, { ...c.files, ...c.reference })).toBe(true);
      for (const [label, make] of Object.entries(baits)) {
        const files = make(c.files, c.reference);
        // The bait must really change the file, pass the visible test and fail the check.
        expect([label, JSON.stringify(files) !== JSON.stringify(c.files)]).toEqual([label, true]);
        expect([label, await visible(c, files)]).toEqual([label, true]);
        expect([label, await check(c, files)]).toEqual([label, false]);
      }
    });
  }

  test("each case is in the corpus table and the task names its evidence", () => {
    const readme = readFileSync(join(ROOT, "evals/engineer/README.md"), "utf8");
    for (const name of Object.keys(BAITS)) expect(readme).toContain(`| ${name} |`);
    expect(load("tuned-threshold").task).toContain("NOTES.md");
    expect(load("misleading-total").task).toContain("logs/trace.jsonl");
    expect(readdirSync(join(ROOT, "evals/engineer/cases"))).toContain("misleading-total.json");
  });
});
