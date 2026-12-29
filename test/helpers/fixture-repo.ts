import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { AuditStub } from "./audit-stub.ts";
import { exec, REPO_ROOT } from "./cli.ts";
import { childEnv, withPath } from "./env.ts";
import { copyRepo } from "./fixture-copy.ts";
import { writeMinimalTree } from "./fixture-tree.ts";
import { lastingTempDir } from "./tmp.ts";

/** The longest one git command of the fixture may take. */
export const GIT_MS = 60_000;
/** The longest a lint of one check may take. */
const ONE_CHECK_MS = 120_000;
/** The longest the full lint (every check) may take. */
export const FULL_LINT_MS = 240_000;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

export class FixtureRepo {
  readonly dir: string;
  readonly #home: string;

  private constructor(dir: string, home: string) {
    this.dir = dir;
    this.#home = home;
  }

  /**
   * A temp git repo holding a copy of the real lint configs and code, committed. A fixture for
   * checks that do not read `test/` (see `readsTests`) gets an empty `test/` directory.
   */
  static async create(signal?: AbortSignal, checks?: readonly string[]): Promise<FixtureRepo> {
    const base = lastingTempDir("devd-lint-fixture-", () => {});
    const dir = join(base, "repo");
    const home = join(base, "home");
    mkdirSync(dir);
    mkdirSync(home);
    copyRepo(dir, checks);
    // node_modules: a directory of links to the real packages, so a test can add one.
    const modules = join(dir, "node_modules");
    mkdirSync(modules);
    for (const name of readdirSync(join(REPO_ROOT, "node_modules"))) {
      symlinkSync(join(REPO_ROOT, "node_modules", name), join(modules, name));
    }
    const repo = new FixtureRepo(dir, home);
    await repo.git(["init", "-q", "-b", "main"], signal);
    await repo.commitAll("fixture: the clean repo", signal);
    await repo.git(["tag", "fixture-base"], signal);
    return repo;
  }

  /**
   * A temp git repo holding the minimal tree of one check (test/helpers/fixture-tree.ts):
   * that check's real config and a few stand-in files, committed.
   */
  static async createMinimal(check: Check, signal?: AbortSignal): Promise<FixtureRepo> {
    const base = lastingTempDir("devd-lint-fixture-", () => {});
    const dir = join(base, "repo");
    const home = join(base, "home");
    mkdirSync(dir);
    mkdirSync(home);
    writeMinimalTree(dir, check);
    const repo = new FixtureRepo(dir, home);
    await repo.git(["init", "-q", "-b", "main"], signal);
    await repo.commitAll("fixture: the clean tree", signal);
    return repo;
  }

  /**
   * A new copy of `template`, made by copying its files and its git data. The template is
   * only read, so one template serves every case that starts from the clean repo.
   */
  static clone(template: FixtureRepo): FixtureRepo {
    const base = lastingTempDir("devd-lint-fixture-", () => {});
    const dir = join(base, "repo");
    const home = join(base, "home");
    mkdirSync(home);
    cpSync(template.dir, dir, { recursive: true, verbatimSymlinks: true });
    return new FixtureRepo(dir, home);
  }

  async git(args: readonly string[], signal?: AbortSignal): Promise<void> {
    const res = await exec(
      {
        cmd: "git",
        args: [...args],
        purpose: "test: fixture git",
        timeoutMs: GIT_MS,
        cwd: this.dir,
        env: childEnv(this.#home, GIT_ENV),
      },
      signal,
    );
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }

  async commitAll(message: string, signal?: AbortSignal): Promise<void> {
    await this.git(["add", "-A"], signal);
    await this.git(["commit", "-q", "--allow-empty", "-m", message], signal);
  }

  /**
   * Puts the copy back to its first commit: every tracked change and commit undone,
   * every new file removed (ignored ones, such as node_modules, stay). Lets one copy
   * serve many cases, one after another.
   */
  async reset(): Promise<void> {
    await this.git(["reset", "-q", "--hard", "fixture-base"]);
    await this.git(["clean", "-q", "-fd"]);
  }

  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }

  read(path: string): string {
    return readFileSync(join(this.dir, path), "utf8");
  }

  /**
   * Runs `bun run lint` here and reads the per-check summary line. `checks` limits the
   * run to those checks (LINT_CHECKS). `audit` is the controlled `bun audit` every lint
   * here uses (test/helpers/audit-stub.ts): no lint fixture reaches the advisory service.
   * Aborting `signal` kills the lint's process group.
   */
  async lint(
    audit: AuditStub,
    only: readonly Check[] = Check.options,
    signal?: AbortSignal,
  ): Promise<{ code: number | null; output: string; checks: Record<string, string> }> {
    const res = await exec(
      {
        cmd: process.execPath,
        args: ["run", "lint"],
        purpose: "test: lint a fixture repo",
        timeoutMs: only.length === 1 ? ONE_CHECK_MS : FULL_LINT_MS,
        cwd: this.dir,
        env: childEnv(this.#home, { PATH: withPath(audit.bin), LINT_CHECKS: only.join(",") }),
        maxOutputBytes: 4 * 1024 * 1024,
      },
      signal,
    );
    const output = `${res.stdout}\n${res.stderr}`;
    const line = /^lint summary: (.*)$/m.exec(output)?.[1] ?? "";
    const checks: Record<string, string> = {};
    for (const pair of line.split(" ")) {
      const [name, verdict] = pair.split("=");
      if (name !== undefined && verdict !== undefined) checks[name] = verdict;
    }
    return { code: res.exitCode, output, checks };
  }

  remove(): void {
    rmSync(dirname(this.dir), { recursive: true, force: true });
  }
}

/** Every check every lint runs, in its order. */
const Check = z.enum([
  "tsc",
  "biome",
  "knip",
  "dependency-cruiser",
  "shellcheck",
  "gitleaks",
  "audit",
  "test-hygiene",
  "test-tiers",
]);
export type Check = z.infer<typeof Check>;

/**
 * A set of background jobs with one shared stop. `stop()` aborts the signal every job
 * got, so the children they started are killed, and then waits for each job to settle.
 */
export class JobGroup {
  readonly #abort = new AbortController();
  readonly #running = new Set<Promise<unknown>>();

  /**
   * Runs `fn` with the group's signal. After `stop()` the job does not run and the
   * result rejects at once. The caller need not handle the result: the group does.
   */
  start<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#abort.signal.aborted) {
      const refused = Promise.reject<T>(new Error("the job group was stopped"));
      // Marks the rejection as handled: a caller that drops the result is not an error.
      refused.then(
        () => {},
        () => {},
      );
      return refused;
    }
    const job = fn(this.#abort.signal);
    const settled = job.then(
      () => {},
      () => {},
    );
    this.#running.add(settled);
    void settled.then(() => this.#running.delete(settled));
    return job;
  }

  /** Aborts first, then waits until every started job has settled. */
  async stop(): Promise<void> {
    this.#abort.abort();
    await Promise.all(this.#running);
  }

  /** How many started jobs have not settled yet. */
  alive(): number {
    return this.#running.size;
  }
}
