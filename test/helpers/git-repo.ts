import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { exec } from "./cli.ts";
import { childEnv } from "./env.ts";
import { lastingTempDir, tempDir } from "./tmp.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** The longest one fixture git command may take. */
export const GIT_MS = 30_000;

/** Built starts by their files, each once per test process (see GitRepo.create). */
const templates = new Map<string, Promise<string>>();

/** A small temp git repo for gates that read a diff. Removed after the current test. */
export class GitRepo {
  readonly dir: string;

  private constructor(dir: string) {
    this.dir = dir;
  }

  /** A repo on `main` whose first commit holds `files`. */
  static async create(files: Readonly<Record<string, string>>, dir = tempDir()): Promise<GitRepo> {
    // The same start is built once per test process and copied: a file copy instead
    // of three git commands. A repo with no remote holds no absolute path.
    const key = JSON.stringify(files);
    let template = templates.get(key);
    if (template === undefined) {
      template = GitRepo.#build(files);
      templates.set(key, template);
    }
    mkdirSync(dir, { recursive: true });
    cpSync(await template, dir, { recursive: true });
    return new GitRepo(dir);
  }

  static async #build(files: Readonly<Record<string, string>>): Promise<string> {
    const dir = lastingTempDir("devd-git-template-", () => templates.clear());
    const repo = new GitRepo(dir);
    await repo.git(["init", "-q", "-b", "main"]);
    for (const [path, text] of Object.entries(files)) repo.write(path, text);
    await repo.commitAll("base");
    return dir;
  }

  async git(args: readonly string[], timeoutMs = GIT_MS): Promise<string> {
    const res = await exec({
      cmd: "git",
      args: [...args],
      purpose: "test: fixture git",
      timeoutMs,
      cwd: this.dir,
      env: childEnv(this.dir, GIT_ENV),
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  }

  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }

  async commitAll(message: string): Promise<void> {
    await this.git(["add", "-A"]);
    await this.git(["commit", "-q", "-m", message]);
  }
}
