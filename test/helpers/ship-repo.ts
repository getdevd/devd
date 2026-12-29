import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { CardId } from "../../src/core/ids.ts";
import { Store } from "../../src/core/store.ts";
import { VerifyResult } from "../../src/verify/verify.ts";
import { exec } from "./cli.ts";
import { childEnv } from "./env.ts";
import { lastingTempDir, tempDir } from "./tmp.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "ship",
  GIT_AUTHOR_EMAIL: "ship@example.invalid",
  GIT_COMMITTER_NAME: "ship",
  GIT_COMMITTER_EMAIL: "ship@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

export const CARD_BRANCH = "devd/A-1";

/**
 * A card branch in a clone of a local bare remote. `main` on the remote holds one
 * commit; the clone has `devd/A-1` checked out. A second clone, `other`, plays a
 * teammate who pushes to the remote. `.devd/` is excluded from git, as in a real repo.
 * Removed after the test.
 */
/** Built starts by their files, each once per test process (see ShipRepo.create). */
const templates = new Map<string, Promise<string>>();

export class ShipRepo {
  readonly remote: string;
  readonly dir: string;
  readonly other: string;
  /** HOME for git and devd. */
  readonly home: string;

  private constructor(root: string) {
    this.remote = join(root, "remote.git");
    this.dir = join(root, "repo");
    this.other = join(root, "other");
    this.home = join(root, "home");
    mkdirSync(this.home, { recursive: true });
  }

  /**
   * The repo lives in `root`, a fresh temp dir removed after the test. Pass a directory
   * that outlives the test when tests run at once: the end of one test removes the plain
   * temp dirs of all of them.
   */
  static async create(
    files: Readonly<Record<string, string>> = {},
    root = tempDir("devd-ship-"),
  ): Promise<ShipRepo> {
    // The same start is built once per test process and copied: a file copy instead of
    // eight git commands.
    const key = JSON.stringify(files);
    let template = templates.get(key);
    if (template === undefined) {
      template = ShipRepo.#build(files);
      templates.set(key, template);
    }
    const from = await template;
    cpSync(from, root, { recursive: true });
    const repo = new ShipRepo(root);
    // Both clones name the template's remote by its path: point them at this copy's.
    for (const clone of [repo.dir, repo.other]) {
      const config = join(clone, ".git", "config");
      writeFileSync(config, readFileSync(config, "utf8").replaceAll(from, root));
    }
    return repo;
  }

  /** The start of every ShipRepo with these files, in a directory kept for the process. */
  static async #build(files: Readonly<Record<string, string>>): Promise<string> {
    const root = lastingTempDir("devd-ship-template-", () => templates.clear());
    const repo = new ShipRepo(root);
    await repo.gitIn(root, ["init", "-q", "--bare", "-b", "main", repo.remote]);
    await repo.gitIn(root, ["clone", "-q", repo.remote, repo.other]);
    await repo.gitIn(repo.other, ["checkout", "-q", "-b", "main"]);
    for (const [path, text] of Object.entries({ "README.md": "app\n", ...files })) {
      repo.writeIn(repo.other, path, text);
    }
    await repo.gitIn(repo.other, ["add", "-A"]);
    await repo.gitIn(repo.other, ["commit", "-q", "-m", "Start the app"]);
    await repo.gitIn(repo.other, ["push", "-q", "origin", "main"]);
    await repo.gitIn(root, ["clone", "-q", repo.remote, repo.dir]);
    repo.write(".git/info/exclude", "/.devd/\n");
    repo.config({});
    await repo.git(["checkout", "-q", "-b", CARD_BRANCH]);
    return root;
  }

  /** Writes `.devd/config.json`: lint and test always pass, unless overridden. */
  config(over: Record<string, unknown>, dir = this.dir): void {
    const base = {
      lint: ["sh", "-c", "exit 0"],
      test: ["sh", "-c", "exit 0"],
      test_report: ".devd/junit.xml",
    };
    this.writeIn(dir, ".devd/config.json", JSON.stringify({ ...base, ...over }));
  }

  env(): Record<string, string> {
    return childEnv(this.home, GIT_ENV);
  }

  async gitIn(cwd: string, args: readonly string[]): Promise<string> {
    const res = await exec({
      cmd: "git",
      args: [...args],
      purpose: "test: ship repo git",
      timeoutMs: 60_000,
      cwd,
      env: this.env(),
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  }

  git(args: readonly string[]): Promise<string> {
    return this.gitIn(this.dir, args);
  }

  writeIn(dir: string, path: string, text: string): void {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }

  write(path: string, text: string): void {
    this.writeIn(this.dir, path, text);
  }

  async commit(files: Readonly<Record<string, string>>, message: string, dir = this.dir) {
    for (const [path, text] of Object.entries(files)) this.writeIn(dir, path, text);
    await this.gitIn(dir, ["add", "-A"]);
    await this.gitIn(dir, ["commit", "-q", "-m", message]);
  }

  /** A teammate lands a commit on the remote's main. */
  async moveMain(path = "TEAM.md", text = "a teammate's change\n"): Promise<string> {
    await this.gitIn(this.other, ["checkout", "-q", "main"]);
    await this.gitIn(this.other, ["pull", "-q", "--ff-only", "origin", "main"]);
    await this.commit({ [path]: text }, "Add a teammate's change", this.other);
    await this.gitIn(this.other, ["push", "-q", "origin", "main"]);
    return this.remoteRef("refs/heads/main");
  }

  /** A teammate pushes one more commit onto the remote card branch. */
  async pushToCardBranch(): Promise<string> {
    await this.gitIn(this.other, ["fetch", "-q", "origin"]);
    await this.gitIn(this.other, ["checkout", "-q", "-B", "tmp", `origin/${CARD_BRANCH}`]);
    await this.commit({ "EXTRA.md": "extra\n" }, "Add an extra file", this.other);
    await this.gitIn(this.other, ["push", "-q", "origin", `HEAD:refs/heads/${CARD_BRANCH}`]);
    return this.remoteRef(`refs/heads/${CARD_BRANCH}`);
  }

  /**
   * The ref's commit on the remote; "" only when the ref does not exist (git exits 1
   * and prints nothing). Any other failure, a timeout included, throws: a failed look
   * is never proof that nothing was pushed.
   */
  async remoteRef(ref: string): Promise<string> {
    const res = await exec({
      cmd: "git",
      args: ["rev-parse", "--verify", "--quiet", ref],
      purpose: "test: ship repo reads a remote ref",
      timeoutMs: 60_000,
      cwd: this.remote,
      env: this.env(),
    });
    if (res.exitCode === 1 && !res.timedOut && res.stdout === "") return "";
    if (res.exitCode !== 0) throw new Error(`git rev-parse ${ref} failed: ${res.stderr}`);
    return res.stdout.trim();
  }

  /** The key verify and review results are stored under for HEAD of `dir`. */
  async key(dir = this.dir): Promise<{ base: string; tree: string }> {
    const base = await this.gitIn(dir, ["merge-base", "HEAD", "refs/remotes/origin/main"]);
    const tree = await this.gitIn(dir, ["rev-parse", "HEAD^{tree}"]);
    return { base, tree };
  }
}

/** Opens the store at `path`, runs `fn` and closes it. */
export function withStore<T>(path: string, fn: (store: Store) => T, clock = new FakeClock()): T {
  const store = Store.open(path, clock);
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return fn(store.value);
  } finally {
    store.value.close();
  }
}

/** Stores a verify result for the card and key, as `devd verify` does. */
export function storeVerify(
  store: Store,
  card: string,
  key: { base: string; tree: string },
  passed: boolean,
  stages: readonly ("static" | "full")[] = ["static", "full"],
  repoKey = "",
): void {
  const result = VerifyResult.parse({
    card_id: card,
    base_commit: key.base,
    head_commit: key.base,
    tree_id: key.tree,
    passed,
    error_code: passed ? null : "tests-failed",
    detail: passed ? null : "the test command exited with code 1",
    class: "no_behaviour",
    reason: "a test fixture",
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: 10,
    verified_at: 500,
  });
  for (const stage of stages) {
    store.putVerification(
      {
        card_id: CardId.parse(card),
        base_commit: key.base,
        tree_id: key.tree,
        passed,
        verified_at: 500,
        result,
      },
      stage,
      repoKey,
    );
  }
}

/** Stores a review verdict for the card and key, as `devd review` does. */
export function storeReview(
  store: Store,
  card: string,
  key: { base: string; tree: string },
  verdict: "PASS" | "FAIL",
): void {
  store.recordReviewVerdict({
    card_id: card,
    base_commit: key.base,
    head_tree: key.tree,
    round: 1,
    verdict,
    findings: "[]",
  });
}
