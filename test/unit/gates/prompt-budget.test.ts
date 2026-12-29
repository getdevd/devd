import { describe, expect, test } from "bun:test";
import type { Change } from "../../../src/gates/review/change.ts";
import type { PriorFinding } from "../../../src/gates/review/lineage.ts";
import {
  budgetPrompt,
  buildPrompt,
  PROMPT_LIMIT,
  type PromptInput,
} from "../../../src/gates/review/prompt.ts";

/** The reviewer refuses an input longer than this. */
const REVIEWER_LIMIT = 1_048_576;
/** The limit the prompt must stay within, written out. */
const LIMIT = 900_000;

/** A one-file diff of exactly `chars` characters, its paths under `prefix`. */
function diffOf(prefix: string, path: string, chars: number): string {
  const head = `diff --git a/${prefix}${path} b/${prefix}${path}\n--- a/${prefix}${path}\n+++ b/${prefix}${path}\n@@ -1 +1 @@\n`;
  return `${head}+${"x".repeat(chars - head.length - 2)}\n`;
}

/** A file of `chars` characters with no backtick and no final newline. */
const fileOf = (path: string, chars: number, letter = "f") => ({
  path,
  text: letter.repeat(chars),
});

/** The characters a file adds when inlined: two separators, its heading, and a 3-tick fence. */
const blockChars = (f: { path: string; text: string }) =>
  2 + `### ${f.path}`.length + 2 + "```\n".length + f.text.length + "\n```".length;

const change = (over: Partial<Change>): Change => ({
  baseCommit: "b".repeat(40),
  headCommit: "h".repeat(40),
  headTree: "t".repeat(40),
  diff: "",
  files: [],
  omitted: [],
  ...over,
});

const input = (c: Change, prior: PriorFinding[] = []): PromptInput => ({
  card: { id: "A-1", title: "Greet the user", description: "Say hello." },
  change: c,
  verify: null,
  round: prior.length === 0 ? 1 : 2,
  checkingFixes: prior.length > 0,
  criteria: [],
  decided: [],
  prior,
});

/** The paths of the inlined files, in prompt order. */
const inlined = (prompt: string) => [...prompt.matchAll(/^### (.+)$/gm)].map((m) => m[1]);

/** The entries of the final "Not inlined" line. */
function notInlined(prompt: string): string[] {
  const m = /\n\nNot inlined: (.*)\.$/.exec(prompt);
  return m?.[1]?.split(", ") ?? [];
}

const prior = (id: string, problem: string): PriorFinding => ({
  id,
  severity: "major",
  file: "src/a.ts",
  line: 1,
  problem,
  fix: "fix it",
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
  disposition: "blocking",
  status: "open",
  first_round: 1,
  rounds: [1],
  row_id: 1,
  first_places: [{ file: "src/a.ts", line: 1 }],
  widened_count: 0,
  waiver: null,
  reply: null,
});

describe("the review prompt budget", () => {
  test("a full review keeps the whole diff and inlines files in order while the prompt fits", () => {
    expect(PROMPT_LIMIT).toBe(LIMIT);
    const diff = diffOf("", "src/big.ts", 700_000);
    const files = Array.from({ length: 8 }, (_, i) => fileOf(`src/f${i}.ts`, 60_000));
    const built = budgetPrompt(input(change({ diff, files })));

    expect(built.text.length).toBeLessThanOrEqual(LIMIT);
    expect(built.text).toContain(`\n${diff}\`\`\``);
    const shown = inlined(built.text);
    const kept = files.slice(0, shown.length);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).toEqual(kept.map((f) => f.path));
    for (const f of kept)
      expect(built.text).toContain(`### ${f.path}\n\n\`\`\`\n${f.text}\n\`\`\``);
    const left = files.slice(shown.length);
    expect(left.length).toBeGreaterThan(0);
    expect(notInlined(built.text)).toEqual(left.map((f) => `${f.path} (too large)`));
    expect(built.budgetOmitted).toBe(left.length);
    // Greedy: the first file left out would not have fit.
    const [next] = left;
    if (next === undefined) throw new Error("no file left out");
    const entry = `${next.path} (too large)`.length + 2;
    expect(built.text.length + blockChars(next) - entry).toBeGreaterThan(LIMIT);

    // The prompt as it was built before the budget: every file inlined, nothing listed.
    const bare = buildPrompt(input(change({ diff })));
    const unbudgeted = bare.length + files.reduce((n, f) => n + blockChars(f), 0);
    expect(built.unbudgetedChars).toBe(unbudgeted);
    expect(unbudgeted).toBeGreaterThan(REVIEWER_LIMIT);
  });

  test("a delta review keeps the whole delta diff and every prior finding", () => {
    const deltaDiff = diffOf("", "src/delta.ts", 600_000);
    const files = Array.from({ length: 10 }, (_, i) => fileOf(`src/c${i}.ts`, 50_000));
    const findings = [prior("F1", "P".repeat(50_000)), prior("F2", "Q".repeat(50_000))];
    const delta = { base: "o".repeat(40), diff: deltaDiff, paths: [], lines: new Map() };
    const built = budgetPrompt(input(change({ delta, files }), findings));

    expect(built.text.length).toBeLessThanOrEqual(LIMIT);
    expect(built.text).toContain(`\n${deltaDiff}\`\`\``);
    for (const f of findings) expect(built.text).toContain(`"problem": "${f.problem}"`);
    expect(built.budgetOmitted).toBeGreaterThan(0);
    expect(notInlined(built.text)).toHaveLength(built.budgetOmitted);
  });

  test("a review of two repos keeps both prefixed diffs and the prefixes of omitted paths", () => {
    const web = diffOf("web/", "src/page.ts", 400_000);
    const api = diffOf("api/", "src/route.ts", 300_000);
    const files = [
      ...Array.from({ length: 4 }, (_, i) => fileOf(`web/src/w${i}.ts`, 60_000)),
      ...Array.from({ length: 4 }, (_, i) => fileOf(`api/src/a${i}.ts`, 60_000)),
    ];
    const built = budgetPrompt(input(change({ diff: web + api, files })));

    expect(built.text.length).toBeLessThanOrEqual(LIMIT);
    expect(built.text).toContain(web);
    expect(built.text).toContain(api);
    expect(built.text).toContain("diff --git a/web/src/page.ts b/web/src/page.ts");
    expect(built.text).toContain("diff --git a/api/src/route.ts b/api/src/route.ts");
    const left = notInlined(built.text);
    expect(left.length).toBe(built.budgetOmitted);
    expect(left).toContain("api/src/a3.ts (too large)");
    for (const name of left) expect(name).toMatch(/^(web|api)\/src\/\w+\.ts \(too large\)$/);
  });

  test("a small change is built as before, with nothing left out by the budget", () => {
    const small = input(
      change({
        diff: "+export const greet = 1;\n",
        files: [{ path: "src/greet.ts", text: "export const greet = 1;\n" }],
        omitted: ["logo.png (binary)"],
      }),
    );
    const built = budgetPrompt(small);
    expect(built.budgetOmitted).toBe(0);
    expect(built.unbudgetedChars).toBe(built.text.length);
    expect(built.text).toBe(buildPrompt(small));
    expect(built.text).toContain("### src/greet.ts\n\n```\nexport const greet = 1;\n```");
    expect(built.text.endsWith("\n\nNot inlined: logo.png (binary).")).toBe(true);
  });
});
