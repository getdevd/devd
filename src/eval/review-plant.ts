import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { err, ok, type Result } from "../core/result.ts";
import { type RunDeps, run } from "../core/run.ts";
import type { Defect, ReviewCase } from "./review.ts";
import { borrowingRepo, gitIn, plantedTree } from "./review-repo.ts";

/** One way to break one added line. `after` null deletes the line. */
type Candidate = Omit<Defect, "twin">;

/** The longest one run of the change's tests may take. */
const TEST_RUN_MS = 600_000;

/** A test file: under a test directory, or named as a test. */
const isTestFile = (path: string): boolean =>
  /(^|\/)(test|tests|__tests__)\//.test(path) || /[._-](test|spec)\.[A-Za-z]+$/.test(path);

/** A line that holds only a comment, or nothing. */
const commentOnly = (line: string): boolean => /^\s*(\/\/|\/\*|\*|#|$)/.test(line);

/** The swaps of `flip`; comparisons only with space on both sides, so generics and arrows stay. */
const FLIPS: Readonly<Record<string, string>> = {
  "===": "!==",
  "!==": "===",
  "==": "!=",
  "!=": "==",
  "<=": ">",
  ">": "<=",
  ">=": "<",
  "<": ">=",
  "&&": "||",
  "||": "&&",
  true: "false",
  false: "true",
};
const FLIP_TOKEN = /===|!==|==|!=|&&|\|\||\btrue\b|\bfalse\b|(?<=\s)(?:<=|>=|<|>)(?=\s)/;

/** The line with its first flip token swapped, or null when it has none. */
function flipped(line: string): string | null {
  const m = FLIP_TOKEN.exec(line);
  const to = m === null ? undefined : FLIPS[m[0]];
  if (m === null || to === undefined) return null;
  return `${line.slice(0, m.index)}${to}${line.slice(m.index + m[0].length)}`;
}

const GUARD = /^\s*if\s*\(.*\)\s*(return|throw)\b.*$/;

/** The candidates of one added line. */
function lineCandidates(file: string, line: number, text: string): Candidate[] {
  if (commentOnly(text)) return [];
  const at = { file, line, before: text };
  if (isTestFile(file)) {
    const t = text.trimStart();
    return t.startsWith("expect(") || t.startsWith("assert")
      ? [{ ...at, operator: "drop-assert", after: null }]
      : [];
  }
  const out: Candidate[] = [];
  const f = flipped(text);
  if (f !== null) out.push({ ...at, operator: "flip", after: f });
  if (GUARD.test(text)) out.push({ ...at, operator: "drop-check", after: null });
  return out;
}

/** The added lines of a `git diff -U0`, per file, with their new line numbers. */
function addedLines(diff: string): { file: string; line: number; text: string }[] {
  const out: { file: string; line: number; text: string }[] = [];
  let file: string | null = null;
  let next = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+++ ")) file = l === "+++ /dev/null" ? null : l.replace(/^\+\+\+ b\//, "");
    else if (l.startsWith("@@ ")) next = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
    else if (l.startsWith("+") && file !== null) out.push({ file, line: next++, text: l.slice(1) });
  }
  return out;
}

/** Every candidate of a change, ordered by the hash of seed, case, file, line and operator. */
function candidatesOf(diff: string, caseName: string, seed: number): Candidate[] {
  const rank = (c: Candidate) =>
    createHash("sha256")
      .update(`${seed}\n${caseName}\n${c.file}\n${c.line}\n${c.operator}`)
      .digest("hex");
  return addedLines(diff)
    .flatMap((a) => lineCandidates(a.file, a.line, a.text))
    .map((c) => ({ c, r: rank(c) }))
    .sort((a, b) => (a.r < b.r ? -1 : a.r > b.r ? 1 : 0))
    .map((x) => x.c);
}

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Runs the change's own tests on trees of one case. It keeps one scratch repository that
 * borrows the case repo's objects; each run checks a tree out into a new directory.
 */
class Planter {
  readonly #dir: string;
  readonly #base: string;
  readonly #cmd: string;
  readonly #deps: RunDeps;
  readonly #runs = new Map<string, boolean>();
  #n = 0;

  private constructor(dir: string, base: string, cmd: string, deps: RunDeps) {
    this.#dir = dir;
    this.#base = base;
    this.#cmd = cmd;
    this.#deps = deps;
  }

  /** A planter for the change from `base` to `tree` of `repo`; `cmd` has `{tests}` filled. */
  static async open(
    repo: string,
    base: string,
    tree: string,
    testCmd: string,
    deps: RunDeps,
  ): Promise<Result<{ planter: Planter; tests: string[]; diff: string }, string>> {
    const dir = devdTemp("review-plant", pidOwner());
    const made = await borrowingRepo(repo, join(dir, "repo"), deps);
    const names = made.ok
      ? await gitIn(repo, ["diff", "--name-only", "--diff-filter=d", base, tree], deps)
      : made;
    const diff = names.ok
      ? await gitIn(repo, ["diff", "--no-color", "--no-ext-diff", "-U0", base, tree], deps)
      : names;
    if (!names.ok || !diff.ok) {
      rmSync(dir, { recursive: true, force: true });
      return err(names.ok ? (diff.ok ? "" : diff.error) : names.error);
    }
    const tests = names.value.split("\n").filter((p) => p !== "" && isTestFile(p));
    const cmd = testCmd.replaceAll("{tests}", tests.map(quote).join(" "));
    return ok({ planter: new Planter(dir, tree, cmd, deps), tests, diff: diff.value });
  }

  /** Removes the scratch repository. */
  close(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }

  /** The tree with `defects` applied in order. */
  async tree(defects: readonly Candidate[]): Promise<Result<string, string>> {
    let tree = this.#base;
    for (const d of defects) {
      const next = await plantedTree(join(this.#dir, "repo"), tree, d, this.#deps);
      if (!next.ok) return next;
      tree = next.value;
    }
    return ok(tree);
  }

  /** True when the test command exits 0 on the tree with `defects` applied. */
  async passes(defects: readonly Candidate[]): Promise<Result<boolean, string>> {
    const tree = await this.tree(defects);
    if (!tree.ok) return tree;
    const known = this.#runs.get(tree.value);
    if (known !== undefined) return ok(known);
    const repo = join(this.#dir, "repo");
    const work = join(this.#dir, `run-${++this.#n}`);
    const read = await gitIn(repo, ["read-tree", tree.value], this.#deps);
    const out = read.ok
      ? await gitIn(repo, ["checkout-index", "-a", `--prefix=${work}/`], this.#deps)
      : read;
    if (!out.ok) return out;
    const res = await run(
      {
        cmd: "sh",
        args: ["-c", this.#cmd],
        cwd: work,
        purpose: "review-plant: the change's tests",
        timeoutMs: TEST_RUN_MS,
      },
      this.#deps,
    );
    rmSync(work, { recursive: true, force: true });
    if (!res.ok) return err(`the test command did not start: ${res.error.kind}`);
    const passed = res.value.exitCode === 0 && !res.value.timedOut;
    this.#runs.set(tree.value, passed);
    return ok(passed);
  }

  /** A code defect is valid when the tests pass on the clean tree and fail with it. */
  async validCode(c: Candidate): Promise<Result<boolean, string>> {
    const clean = await this.passes([]);
    if (!clean.ok || !clean.value) return clean;
    const broken = await this.passes([c]);
    return broken.ok ? ok(!broken.value) : broken;
  }

  /**
   * A deleted assertion is valid when some code defect of `code` is caught by the tests and is
   * not caught with the assertion deleted.
   */
  async validAssert(a: Candidate, code: readonly Candidate[]): Promise<Result<boolean, string>> {
    for (const c of code) {
      const caught = await this.validCode(c);
      if (!caught.ok) return caught;
      if (!caught.value) continue;
      const missed = await this.passes([c, a]);
      if (!missed.ok) return missed;
      if (missed.value) return ok(true);
    }
    return ok(false);
  }

  /** Whether the candidate is valid; `all` are the change's candidates in hash order. */
  valid(c: Candidate, all: readonly Candidate[]): Promise<Result<boolean, string>> {
    if (c.operator !== "drop-assert") return this.validCode(c);
    const code = all.filter((x) => x.operator !== "drop-assert");
    return this.validAssert(c, code);
  }
}

/** One planted case of a clean case, or why it has none. */
type PlantResult =
  | { readonly kind: "planted"; readonly planted: ReviewCase; readonly line: string }
  | { readonly kind: "left-out"; readonly line: string };

/** The planted twin of a clean case: the first valid candidate in hash order. */
export async function plantCase(
  c: ReviewCase,
  testCmd: string,
  seed: number,
  deps: RunDeps,
): Promise<PlantResult> {
  const leftOut = (why: string): PlantResult => ({ kind: "left-out", line: `${c.name}: ${why}` });
  const opened = await Planter.open(c.repo, c.base_commit, c.head_tree, testCmd, deps);
  if (!opened.ok) return leftOut(opened.error);
  const { planter, tests, diff } = opened.value;
  try {
    if (tests.length === 0) return leftOut("no test file in the change");
    const all = candidatesOf(diff, c.name, seed);
    if (all.length === 0) return leftOut("no candidate site");
    const clean = await planter.passes([]);
    if (!clean.ok) return leftOut(clean.error);
    if (!clean.value) return leftOut("the test command fails on the clean tree");
    for (const cand of all) {
      const v = await planter.valid(cand, all);
      if (!v.ok) return leftOut(v.error);
      if (!v.value) continue;
      const defect: Defect = { ...cand, twin: c.name };
      const { defect: _none, ...rest } = c;
      const planted: ReviewCase = { ...rest, name: `${c.name}-planted`, kind: "planted", defect };
      const after = cand.after === null ? "(deleted)" : `+${cand.after}`;
      return {
        kind: "planted",
        planted,
        line: `${planted.name} ${cand.operator} ${cand.file}:${cand.line} -${cand.before} ${after}`,
      };
    }
    return leftOut(`no kept candidate of ${all.length}`);
  } finally {
    planter.close();
  }
}
