/**
 * devd marks what it makes: each worktree gets `devd-origin` in its git admin folder, and each
 * session environment makes every clone of the session copy a git template with the same mark.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import * as runnerModule from "../../../src/sessions/runner.ts";
import { makeCardWorktree } from "../../../src/sessions/worktree.ts";
import { recreateWorktree } from "../../../src/sessions/worktrees.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const { sessionEnv } = runnerModule;
/** `writeGitTemplate` of the runner: "missing" where the runner has none, so a base without it fails by assertion. */
function writeGitTemplate(spec: SessionSpec): string | null {
  return typeof runnerModule.writeGitTemplate === "function"
    ? runnerModule.writeGitTemplate(spec)
    : "missing";
}
const clock = new SupervisedClock(0);
const deps = { clock, logger: new MemoryLogger(clock) };

/** Runs git in `cwd` and returns its trimmed output. */
async function git(cwd: string, args: string[]): Promise<string> {
  const res = await exec({
    cmd: tool("git"),
    args: ["-C", cwd, ...args],
    purpose: "test: build a repository fixture",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
    env: childEnv(cwd, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

/** The text of the mark in the git admin folder of a worktree, or null when there is none. */
async function markOf(path: string): Promise<string | null> {
  const file = join(await adminOf(path), "devd-origin");
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** A home with a clone `proj` of a bare origin that holds one commit on main. */
async function makeRig() {
  const root = tempDir();
  const home = join(root, "home");
  const origin = join(root, "origin.git");
  const repo = join(home, "proj");
  mkdirSync(home, { recursive: true });
  await git(root, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(root, ["clone", "-q", origin, repo]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  await git(repo, ["push", "-q", "origin", "HEAD:main"]);
  await git(repo, ["fetch", "-q", "origin"]);
  await git(repo, ["branch", "-q", "--set-upstream-to=origin/main", "main"]);
  return { root, home, origin, repo };
}

async function adminOf(path: string): Promise<string> {
  return git(path, ["rev-parse", "--absolute-git-dir"]);
}

describe("devd-origin marks", () => {
  test("a worktree made for a card holds owner=<card> outside its working tree", async () => {
    const r = await makeRig();
    const made = await makeCardWorktree(r.repo, LinearId.parse("FRX-1"), deps);
    if (!made.ok) throw new Error(made.error);
    expect(await markOf(made.value.path)).toBe("owner=FRX-1\n");
    expect(await git(made.value.path, ["status", "--porcelain"])).toBe("");
  });

  test("a worktree whose mark cannot be written is not left behind", async () => {
    const r = await makeRig();
    const failing = {
      ...deps,
      worktreeGit: async (dir: string, args: readonly string[]) => {
        const res = await exec({
          cmd: tool("git"),
          args: args.includes("devd-mark") ? ["-C", dir, "no-such-command"] : ["-C", dir, ...args],
          purpose: "test: git that cannot mark",
          // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
          timeoutMs: 20_000,
          env: childEnv(dir),
        });
        return { exitCode: res.exitCode ?? 1, stdout: res.stdout, stderr: res.stderr };
      },
    };
    const made = await makeCardWorktree(r.repo, LinearId.parse("FRX-1"), failing);
    expect(made.ok).toBe(false);
    expect(existsSync(join(r.repo, ".devd/worktrees/FRX-1"))).toBe(false);
    expect(await git(r.repo, ["branch", "--list", "devd/FRX-1"])).toBe("");
  });

  test("a worktree re-created for a gone session is marked too", async () => {
    const r = await makeRig();
    const cwd = join(r.repo, ".devd/worktrees/FRX-1");
    await git(r.repo, ["branch", "devd/FRX-1", "main"]);
    const runner = gitRunner({ clock, logger: new MemoryLogger(clock), env: childEnv(r.repo) });
    const res = await recreateWorktree({ cwd, card_id: "FRX-1" }, runner);
    expect(res).toEqual({ ok: true, value: true });
    expect(await markOf(cwd)).toBe("owner=FRX-1\n");
    expect(await git(cwd, ["status", "--porcelain"])).toBe("");
  });
});

describe("sessionEnv git template", () => {
  const spec = (
    target: SessionSpec["target"],
    home: string,
    env: Record<string, string>,
  ): SessionSpec => ({
    target,
    cwd: "/w",
    rolePromptFile: "/r",
    firstMessage: "go",
    env: { HOME: home, PATH: "/usr/bin", ...env },
    tools: { mcpServers: {}, allowedTools: [] },
  });
  const engineer: SessionSpec["target"] = { role: "engineer", card: LinearId.parse("FRX-1") };

  test("appends init.templateDir after the entries the caller has, and writes the template", async () => {
    const r = await makeRig();
    const base = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
    };
    const env = sessionEnv(spec(engineer, r.home, base), "id");
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("core.autocrlf");
    expect(env.GIT_CONFIG_VALUE_0).toBe("false");
    expect(env.GIT_CONFIG_KEY_1).toBe("init.templateDir");
    expect(env.GIT_CONFIG_VALUE_1).toBe(join(r.home, ".devd/git-template/FRX-1"));
    expect(writeGitTemplate(spec(engineer, r.home, base))).toBeNull();
    expect(readFileSync(join(r.home, ".devd/git-template/FRX-1/devd-origin"), "utf8")).toBe(
      "owner=FRX-1\n",
    );

    // A real clone made with that environment carries the mark.
    const dest = join(r.root, "clone");
    const res = await exec({
      cmd: tool("git"),
      args: ["clone", "-q", r.origin, dest],
      purpose: "test: clone with the session environment",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 20_000,
      env: childEnv(r.home, {
        GIT_CONFIG_COUNT: env.GIT_CONFIG_COUNT ?? "",
        GIT_CONFIG_KEY_0: env.GIT_CONFIG_KEY_0 ?? "",
        GIT_CONFIG_VALUE_0: env.GIT_CONFIG_VALUE_0 ?? "",
        GIT_CONFIG_KEY_1: env.GIT_CONFIG_KEY_1 ?? "",
        GIT_CONFIG_VALUE_1: env.GIT_CONFIG_VALUE_1 ?? "",
      }),
    });
    expect(res.exitCode).toBe(0);
    expect(readFileSync(join(dest, ".git/devd-origin"), "utf8")).toBe("owner=FRX-1\n");
  });

  test("another role gets its own template owner", async () => {
    const r = await makeRig();
    const env = sessionEnv(spec({ role: "em" }, r.home, {}), "id");
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_VALUE_0?.endsWith("git-template/role-em")).toBe(true);
    expect(writeGitTemplate(spec({ role: "em" }, r.home, {}))).toBeNull();
    expect(existsSync(join(r.home, ".devd/git-template/role-em/devd-origin"))).toBe(true);
  });

  test("a template that cannot be written is reported, so the launch can refuse", async () => {
    const r = await makeRig();
    writeFileSync(join(r.home, ".devd"), "a file where the folder should be");
    expect(writeGitTemplate(spec(engineer, r.home, {}))).toContain(
      "could not write the clone mark template",
    );
  });
});
