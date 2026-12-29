import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest, run } from "../../../src/core/run.ts";
import { reconcileCodexPrivate } from "../../../src/sessions/codex/reconcile.ts";
import { openCodexStagingRecord } from "../../../src/sessions/codex/staging-record.ts";
import { srtConfinedRun } from "../../../src/sessions/srt.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, realDeps } from "../../helpers/env.ts";
import { writeRepoConfig } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "7a1f3c52-9d4e-4b8a-8c21-5e6d0f3a9b12";
const BRANCH = "lower-workspace_AGX-9002";
const ident = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];

async function fixture() {
  const root = tempDir();
  const env = childEnv(root);
  const git = async (...args: string[]) => {
    const output = await exec({
      cmd: "git",
      args,
      cwd: root,
      env,
      // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
      timeoutMs: 10_000,
      purpose: "private amend fixture",
    });
    if (output.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${output.stderr}`);
    return output.stdout.trim();
  };
  const source = join(root, "source");
  await git("init", "-b", "main", source);
  writeFileSync(join(source, "file"), "old\n");
  await git("-C", source, "add", "--", "file");
  await git("-C", source, ...ident, "commit", "-m", "Initial files");
  await git("-C", source, "update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(source, ".devd"));
  writeRepoConfig(source, { default_branch: "main" });
  const worktree = join(root, "assignment");
  await git("-C", source, "worktree", "add", "-b", BRANCH, worktree);
  const lockDir = join(root, "locks");
  const deps = realDeps(env);
  const opened = await openCodexStagingRecord(lockDir, ID, worktree, deps, env);
  if (!opened.ok) throw new Error(opened.error);
  const directory = opened.value.directory;
  const priv = ["--git-dir", directory, "--work-tree", worktree];
  const fake: typeof run = async (req) => {
    const parsed = JSON.parse(readFileSync(req.args?.[1] ?? "", "utf8"));
    expect(parsed.filesystem.allowWrite).toEqual([directory]);
    const inner: RunRequest = { ...req, cmd: req.args?.[3] ?? "", args: req.args?.slice(4) ?? [] };
    // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
    return ok(await exec({ ...inner, timeoutMs: 10_000 }));
  };
  const sandboxed = srtConfinedRun({
    srt: "srt",
    writable: [directory],
    settingsDir: join(root, "srt"),
    exec: fake,
  });
  const reconcile = () =>
    reconcileCodexPrivate({ lockDir, sessionId: ID, worktree, sandboxed, deps, env });
  const checkpoint = () => readFileSync(join(lockDir, `codex-published-${ID}`), "utf8");
  return { git, worktree, priv, reconcile, checkpoint };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function commitPrivate(f: Fixture, file: string, text: string, message: string) {
  writeFileSync(join(f.worktree, file), text);
  await f.git(...f.priv, "add", "--", file);
  await f.git(...f.priv, ...ident, "commit", "-m", message);
  return f.git(...f.priv, "rev-parse", "HEAD");
}

const headOf = (f: Fixture) => f.git("-C", f.worktree, "rev-parse", "HEAD");

test("an amended message is published and the files stay", async () => {
  const f = await fixture();
  const first = await commitPrivate(f, "file", "new\n", "Update the file");
  expect((await f.reconcile()).ok).toBe(true);
  await f.git(...f.priv, ...ident, "commit", "--amend", "-m", "Update the file with a new text");
  const amended = await f.git(...f.priv, "rev-parse", "HEAD");
  expect(amended).not.toBe(first);
  expect((await f.reconcile()).ok).toBe(true);
  expect(await headOf(f)).toBe(amended);
  expect(f.checkpoint()).toBe(amended);
  expect(readFileSync(join(f.worktree, "file"), "utf8")).toBe("new\n");
  expect(await f.git("-C", f.worktree, "status", "--porcelain")).toBe("");
});

test("an amend that changes a file is published", async () => {
  const f = await fixture();
  await commitPrivate(f, "file", "new\n", "Update the file");
  expect((await f.reconcile()).ok).toBe(true);
  writeFileSync(join(f.worktree, "file"), "newer\n");
  await f.git(...f.priv, "add", "--", "file");
  await f.git(...f.priv, ...ident, "commit", "--amend", "-m", "Update the file again");
  const amended = await f.git(...f.priv, "rev-parse", "HEAD");
  expect((await f.reconcile()).ok).toBe(true);
  expect(await headOf(f)).toBe(amended);
  expect(f.checkpoint()).toBe(amended);
  expect(readFileSync(join(f.worktree, "file"), "utf8")).toBe("newer\n");
});

test("a commit without a parent is still refused", async () => {
  const f = await fixture();
  const kept = await commitPrivate(f, "file", "new\n", "Update the file");
  expect((await f.reconcile()).ok).toBe(true);
  const tree = await f.git(...f.priv, "rev-parse", `${kept}^{tree}`);
  const root = await f.git(...f.priv, ...ident, "commit-tree", tree, "-m", "Alone");
  await f.git(...f.priv, "update-ref", `refs/heads/${BRANCH}`, root);
  const refused = await f.reconcile();
  expect(refused.ok).toBe(false);
  expect(await headOf(f)).toBe(kept);
});
