import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { exec } from "./cli.ts";
import { childEnv } from "./env.ts";
import { lastingTempDir, tempDir } from "./tmp.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "sandbox",
  GIT_AUTHOR_EMAIL: "sandbox@example.invalid",
  GIT_COMMITTER_NAME: "sandbox",
  GIT_COMMITTER_EMAIL: "sandbox@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** The bug on main: add() subtracts. */
const BUGGY = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";
const FIXED = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

const HEADER =
  'import { expect, test } from "bun:test";\nimport { add } from "../src/math.ts";\n\n';
/** Passes on main as well: subtracting zero is adding zero. */
const OLD_TEST = 'test("adds zero", () => {\n  expect(add(2, 0)).toBe(2);\n});\n';
const NEW_TESTS =
  'test("adds two numbers", () => {\n  expect(add(2, 3)).toBe(5);\n});\n' +
  'test("adds negatives", () => {\n  expect(add(-1, -1)).toBe(-2);\n});\n';

export const TEST_FILE = "test/math.test.ts";
export const REPORT = ".devd/junit.xml";
export const ID_TWO = `${TEST_FILE} > adds two numbers`;
export const ID_NEG = `${TEST_FILE} > adds negatives`;

/** The fix check command: the declared test file, with a JUnit report at REPORT. */
export const FIX_COMMAND = [
  process.execPath,
  "test",
  "--reporter=junit",
  `--reporter-outfile=${REPORT}`,
  TEST_FILE,
];

/**
 * A small Bun project in a temp git repo. `main` holds the bug and a test that passes
 * either way; the branch `fix` is checked out with nothing on it yet. `.devd/` holds
 * the repo config and is excluded from git, as in a real repo. Removed after the test.
 */
/** The deadline of each sandbox git command. They end in milliseconds; a hang is killed here. */
const GIT_MS = 10_000;

/** The built start of every SandboxRepo of this test process. */
const templates = new Map<number, Promise<string>>();

const FixBody = z.looseObject({
  fix_check: z.looseObject({ test_files: z.array(z.string()).optional() }).optional(),
  targeted_tests: z.array(z.string()).optional(),
});

export class SandboxRepo {
  readonly dir: string;
  /** The HOME for devd: its machine config, store and log live in `<home>/.devd/`. */
  readonly home: string;
  /** A scratch directory outside the repo, for check files and markers. */
  readonly scratch: string;

  private readonly gitTimeoutMs: number;

  private constructor(root: string, gitTimeoutMs: number) {
    this.gitTimeoutMs = gitTimeoutMs;
    this.dir = join(root, "repo");
    this.home = join(root, "home");
    this.scratch = join(root, "scratch");
    for (const d of [this.dir, this.home, this.scratch]) mkdirSync(d, { recursive: true });
  }

  static async create(gitTimeoutMs = GIT_MS): Promise<SandboxRepo> {
    // Keep templates with different deadlines separate, even in a shared test process.
    let template = templates.get(gitTimeoutMs);
    if (template === undefined) {
      template = SandboxRepo.#build(gitTimeoutMs);
      templates.set(gitTimeoutMs, template);
    }
    const root = tempDir("devd-sandbox-");
    cpSync(await template, root, { recursive: true });
    return new SandboxRepo(root, gitTimeoutMs);
  }

  static async #build(gitTimeoutMs: number): Promise<string> {
    const root = lastingTempDir("devd-sandbox-template-", () => {
      templates.delete(gitTimeoutMs);
    });
    const repo = new SandboxRepo(root, gitTimeoutMs);
    await repo.git(["init", "-q", "-b", "main"]);
    repo.write(".git/info/exclude", "/.devd/\n");
    repo.config({});
    repo.write("src/math.ts", BUGGY);
    repo.write(TEST_FILE, HEADER + OLD_TEST);
    await repo.commitAll("the add function");
    await repo.git(["checkout", "-q", "-b", "fix"]);
    return root;
  }

  /** Writes `.devd/config.json`: lint always passes and test runs `bun test`, unless overridden. */
  config(over: Record<string, unknown>): void {
    const base = {
      lint: ["sh", "-c", "exit 0"],
      test: [process.execPath, "test"],
      test_report: REPORT,
      verify: {
        targeted_cmd: `${process.execPath} test {files}`,
        test_globs: ["test/**/*.test.ts"],
      },
    };
    this.write(".devd/config.json", JSON.stringify({ ...base, ...over }));
  }

  /** Commits the correct fix: add() adds, and two new tests that fail on main. */
  async commitFix(): Promise<void> {
    this.writeFix();
    await this.commitTests();
  }

  /** Commits the two new tests, and whatever else the working tree holds. */
  async commitTests(): Promise<void> {
    this.write(TEST_FILE, HEADER + OLD_TEST + NEW_TESTS);
    await this.commitAll("fix add");
  }

  /** Writes the fix to the working tree only. */
  writeFix(): void {
    this.write("src/math.ts", FIXED);
  }

  async git(args: readonly string[], env: Record<string, string> = {}): Promise<string> {
    const res = await exec({
      cmd: "git",
      args: [...args],
      purpose: "test: sandbox git",
      timeoutMs: this.gitTimeoutMs,
      cwd: this.dir,
      env: childEnv(this.home, { ...GIT_ENV, ...env }),
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  }

  async commitAll(message: string): Promise<void> {
    await this.git(["add", "-A"]);
    await this.git(["commit", "-q", "-m", message]);
  }

  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }

  /** Writes a check file outside the repo and returns its path. */
  check(body: unknown, name = "check.json"): string {
    const path = join(this.scratch, name);
    // A fix check lists its test files as the targeted tests, as the two-stage verify needs.
    const parsed = FixBody.safeParse(body);
    const withTargeted =
      parsed.success &&
      parsed.data.fix_check !== undefined &&
      parsed.data.targeted_tests === undefined
        ? { ...parsed.data, targeted_tests: parsed.data.fix_check.test_files ?? [TEST_FILE] }
        : body;
    writeFileSync(
      path,
      typeof withTargeted === "string" ? withTargeted : JSON.stringify(withTargeted),
    );
    return path;
  }

  /** The environment devd runs with: the controlled child environment, with this HOME. */
  env(): Record<string, string> {
    return childEnv(this.home);
  }
}
