import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shipDeadlineMs } from "../../../src/cli/ship.ts";
import * as runModule from "../../../src/core/run.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { boundedGitRunner } from "../../helpers/bounded-git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded at run time: where the module is missing, each test fails by its assertion.
const hooksModule = await import("../../../src/sessions/git-hooks.ts").catch(() => null);

/** The hooks folder of a command, as the entry point of devd makes it. */
function gitHooksFolderOf(opts: {
  config: Parameters<NonNullable<typeof hooksModule>["gitHooksFolderOf"]>[0]["config"];
  env: Record<string, string>;
  platform: string;
}): string | null {
  expect(hooksModule).not.toBeNull();
  if (hooksModule === null) throw new Error("no git-hooks module");
  return hooksModule.gitHooksFolderOf(opts);
}

/** Gives each git request of this process the hooks folder; null clears it. */
function useGitHooksFolder(folder: string | null): string | null {
  expect(typeof runModule.useGitHooksFolder).toBe("function");
  return runModule.useGitHooksFolder(folder);
}

afterEach(() => {
  if (typeof runModule.useGitHooksFolder === "function") runModule.useGitHooksFolder(null);
});

/** The longest one command of a test may take. */
const STEP_MS = 30_000;

/** Runs `cmd` in `cwd` with the given environment, as a real child with a real deadline. */
function sh(cwd: string, cmd: string, args: string[], env: Record<string, string>) {
  return exec({ cmd, args, purpose: "test: git hooks", timeoutMs: STEP_MS, cwd, env });
}

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}

/** A repo with a bare local remote, a tracked hooks folder and one commit. */
async function repo(hook: string | null) {
  const root = tempDir();
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const env = childEnv(root);
  mkdirSync(work);
  await sh(root, "git", ["init", "--bare", "-q", remote], env);
  await sh(work, "git", ["init", "-q", "-b", "main"], env);
  await sh(work, "git", ["config", "user.email", "t@example.com"], env);
  await sh(work, "git", ["config", "user.name", "t"], env);
  await sh(work, "git", ["remote", "add", "origin", remote], env);
  write(join(work, "a.txt"), "a\n");
  if (hook !== null) {
    write(join(work, ".githooks", "pre-push"), hook, 0o755);
    await sh(work, "git", ["config", "core.hooksPath", ".githooks"], env);
  }
  await sh(work, "git", ["add", "."], env);
  await sh(work, "git", ["commit", "-q", "-m", "one"], env);
  return { root, work, remote, env };
}

/** A `srt` that logs its arguments and runs the command after `--`. */
function fakeSrt(root: string): { srt: string; log: string } {
  const log = join(root, "srt.log");
  const srt = join(root, "bin", "srt");
  write(
    srt,
    `#!/bin/sh\necho "$@" >> '${log}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`,
    0o755,
  );
  return { srt, log };
}

/** The hooks folder of a darwin standalone config; `srt` is on the PATH when given. */
function folderFor(root: string, srtDir: string | null) {
  const devdHome = join(root, "devd-home");
  const folder = gitHooksFolderOf({
    config: {},
    env: {
      DEVD_HOME: devdHome,
      HOME: root,
      PATH: `${srtDir === null ? "" : `${srtDir}:`}/usr/bin:/bin`,
    },
    platform: "darwin",
  });
  if (folder === null) throw new Error("no folder");
  return folder;
}

const PUSH = ["push", "origin", "main"];

describe("git hooks in srt", () => {
  test("a push starts the pre-push hook through srt, with its arguments and input", async () => {
    const r = await repo("#!/bin/sh\n");
    const out = join(r.root, "hook-env.txt");
    write(
      join(r.work, ".githooks", "pre-push"),
      `#!/bin/sh\nenv > '${out}'\ncat > '${r.root}/stdin.txt'\necho "$@" > '${r.root}/args.txt'\n`,
      0o755,
    );
    const { srt, log } = fakeSrt(r.root);
    const folder = folderFor(r.root, join(srt, ".."));
    useGitHooksFolder(folder);
    const env = { ...r.env, ANTHROPIC_API_KEY: "secret", CLAUDE_CODE_OAUTH_TOKEN: "secret" };
    const res = await sh(r.work, "git", PUSH, env);
    expect(res.exitCode).toBe(0);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("--settings");
    expect(calls[0]).toContain(`-- ${join(r.work, ".githooks", "pre-push")} origin ${r.remote}`);
    expect(readFileSync(join(r.root, "args.txt"), "utf8").trim()).toBe(`origin ${r.remote}`);
    expect(readFileSync(join(r.root, "stdin.txt"), "utf8")).toContain("refs/heads/main");
    const seen = readFileSync(out, "utf8");
    expect(seen).not.toMatch(/^GIT_CONFIG_(COUNT|KEY|VALUE)/m);
    expect(seen).not.toContain("DEVD_GIT_HOOKS_FROM");
    expect(seen).not.toContain("ANTHROPIC_API_KEY");
    expect(seen).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(seen).toContain("GIT_CONFIG_NOSYSTEM=1");
  });

  test("a hook that exits 1 stops the push", async () => {
    const r = await repo("#!/bin/sh\nexit 1\n");
    const { srt } = fakeSrt(r.root);
    useGitHooksFolder(folderFor(r.root, join(srt, "..")));
    const res = await sh(r.work, "git", PUSH, r.env);
    expect(res.exitCode).not.toBe(0);
    const heads = await sh(r.remote, "git", ["branch", "--list"], r.env);
    expect(heads.stdout.trim()).toBe("");
  });

  test("a repo with no hook pushes with no srt call", async () => {
    const r = await repo(null);
    const { srt, log } = fakeSrt(r.root);
    useGitHooksFolder(folderFor(r.root, join(srt, "..")));
    const res = await sh(r.work, "git", PUSH, r.env);
    expect(res.exitCode).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  test("a hook and no srt fail the push, name srt and do not run the hook", async () => {
    const r = await repo(null);
    const ran = join(r.root, "ran.txt");
    write(join(r.work, ".githooks", "pre-push"), `#!/bin/sh\ntouch '${ran}'\n`, 0o755);
    await sh(r.work, "git", ["config", "core.hooksPath", ".githooks"], r.env);
    useGitHooksFolder(folderFor(r.root, null));
    const res = await sh(r.work, "git", PUSH, { ...r.env, PATH: "/usr/bin:/bin" });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("srt");
    expect(existsSync(ran)).toBe(false);
  });

  test("a command that is not git gets none of the variables", async () => {
    const r = await repo(null);
    useGitHooksFolder(folderFor(r.root, null));
    const res = await sh(r.root, "env", [], r.env);
    expect(res.stdout).not.toMatch(/GIT_CONFIG_(COUNT|KEY|VALUE)|DEVD_GIT_HOOKS_FROM/);
  });

  test("git config entries that were there stay, and come back for the hook", async () => {
    const r = await repo('#!/bin/sh\nenv > "$0.env"\n');
    const { srt } = fakeSrt(r.root);
    useGitHooksFolder(folderFor(r.root, join(srt, "..")));
    const env = {
      ...r.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "c",
    };
    const res = await sh(r.work, "git", PUSH, env);
    expect(res.exitCode).toBe(0);
    const seen = readFileSync(join(r.work, ".githooks", "pre-push.env"), "utf8");
    expect(seen).toContain("GIT_CONFIG_COUNT=1");
    expect(seen).toContain("GIT_CONFIG_KEY_0=a.b");
    expect(seen).not.toContain("GIT_CONFIG_KEY_1");
  });

  test("a setting gives back the folder that was set before it", () => {
    expect(useGitHooksFolder("/one")).toBeNull();
    expect(runModule.useGitHooksFolder("/two")).toBe("/one");
    expect(runModule.useGitHooksFolder(null)).toBe("/two");
  });

  test("linux, and darwin with an hq block, run hooks directly", () => {
    const env = { DEVD_HOME: join(tempDir(), "h"), PATH: "/usr/bin" };
    expect(gitHooksFolderOf({ config: {}, env, platform: "linux" })).toBeNull();
    expect(
      gitHooksFolderOf({
        config: { hq: { host: "h", user: "u", key: "/k" } },
        env,
        platform: "darwin",
      }),
    ).toBeNull();
  });

  test("the ship time limit of a repo with no hook is the short one", async () => {
    const r = await repo(null);
    const { srt } = fakeSrt(r.root);
    useGitHooksFolder(folderFor(r.root, join(srt, "..")));
    expect(await shipDeadlineMs(boundedGitRunner, r.work, undefined)).toBe(SHIP_DEADLINE_MS);
  });
});
