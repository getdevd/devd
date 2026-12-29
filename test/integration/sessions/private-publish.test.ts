import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const ID = "7a1f3c52-9d4e-4b8a-8c21-5e6d0f3a9b11";
const BRANCH = "lower-workspace_AGX-9001";
const ident = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];

async function fixture(opts: { submodule?: boolean } = {}) {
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
      purpose: "private publish fixture",
    });
    if (output.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${output.stderr}`);
    return output.stdout.trim();
  };
  const source = join(root, "source");
  await git("init", "-b", "main", source);
  writeFileSync(join(source, "file"), "old\n");
  writeFileSync(join(source, "other"), "other\n");
  await git("-C", source, "add", "--", "file", "other");
  if (opts.submodule)
    await git(
      "-C",
      source,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${"a".repeat(40)},vendor`,
    );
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
  const settings: { allowWrite: string[]; allowedDomains: string[] }[] = [];
  const calls: RunRequest[] = [];
  const fake: typeof run = async (req) => {
    const file = req.args?.[1] ?? "";
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    settings.push({
      allowWrite: parsed.filesystem.allowWrite,
      allowedDomains: parsed.network.allowedDomains,
    });
    const inner: RunRequest = { ...req, cmd: req.args?.[3] ?? "", args: req.args?.slice(4) ?? [] };
    calls.push(inner);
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
  const checkpoint = () => {
    const path = join(lockDir, `codex-published-${ID}`);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  return {
    root,
    env,
    git,
    source,
    worktree,
    lockDir,
    directory,
    priv,
    reconcile,
    settings,
    calls,
    checkpoint,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A commit of the session in the private folder. */
async function commitPrivate(f: Fixture, file: string, text: string, message: string) {
  writeFileSync(join(f.worktree, file), text);
  await f.git(...f.priv, "add", "--", file);
  await f.git(...f.priv, ...ident, "commit", "-m", message);
  return f.git(...f.priv, "rev-parse", "HEAD");
}

const headOf = (f: Fixture) => f.git("-C", f.worktree, "rev-parse", "HEAD");
const privateHead = (f: Fixture) => f.git(...f.priv, "rev-parse", "HEAD");

test("a private commit moves the worktree branch and index and leaves the files", async () => {
  const f = await fixture();
  const commit = await commitPrivate(f, "file", "new\n", "Update the file");
  expect(await headOf(f)).not.toBe(commit);
  const done = await f.reconcile();
  expect(done).toEqual({ ok: true, value: expect.any(String) });
  expect(await headOf(f)).toBe(commit);
  expect(await f.git("-C", f.worktree, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(f.worktree, "file"), "utf8")).toBe("new\n");
  expect(f.checkpoint()).toBe(commit);
});

test("nothing new means nothing is written", async () => {
  const f = await fixture();
  const commit = await commitPrivate(f, "file", "new\n", "Update the file");
  expect((await f.reconcile()).ok).toBe(true);
  const before = f.calls.length;
  const reflog = await f.git("-C", f.worktree, "reflog", "show", BRANCH);
  expect((await f.reconcile()).ok).toBe(true);
  const writes = f.calls
    .slice(before)
    .filter((c) => ["update-ref", "read-tree", "bundle"].some((verb) => c.args?.includes(verb)));
  expect(writes).toEqual([]);
  expect(await f.git("-C", f.worktree, "reflog", "show", BRANCH)).toBe(reflog);
  expect(f.checkpoint()).toBe(commit);
});

test("after a worktree commit the private head follows and the next commit publishes", async () => {
  const f = await fixture();
  writeFileSync(join(f.worktree, "other"), "from outside\n");
  await f.git("-C", f.worktree, "add", "--", "other");
  await f.git("-C", f.worktree, ...ident, "commit", "-m", "Edit from outside");
  const outside = await headOf(f);
  expect((await f.reconcile()).ok).toBe(true);
  expect(await privateHead(f)).toBe(outside);
  const next = await commitPrivate(f, "file", "newer\n", "Update the file");
  expect((await f.reconcile()).ok).toBe(true);
  expect(await headOf(f)).toBe(next);
  expect(f.checkpoint()).toBe(next);
});

test("a step cut after any write is finished by the next call", async () => {
  const f = await fixture();
  const commit = await commitPrivate(f, "file", "new\n", "Update the file");
  // Cut after the worktree branch moved: the checkpoint is still the old head.
  const first = await f.reconcile();
  expect(first.ok).toBe(true);
  writeFileSync(
    join(f.lockDir, `codex-published-${ID}`),
    await f.git("-C", f.worktree, "rev-parse", `${commit}~1`),
  );
  const record = JSON.parse(readFileSync(join(f.lockDir, `codex-staging-${ID}.json`), "utf8"));
  writeFileSync(
    join(f.lockDir, `codex-staging-${ID}.json`),
    JSON.stringify({ ...record, head: await f.git("-C", f.worktree, "rev-parse", `${commit}~1`) }),
  );
  expect((await f.reconcile()).ok).toBe(true);
  expect(f.checkpoint()).toBe(commit);
  expect(await headOf(f)).toBe(commit);
  // Cut after the worktree moved but before the private branch followed.
  writeFileSync(join(f.worktree, "other"), "again\n");
  await f.git("-C", f.worktree, "add", "--", "other");
  await f.git("-C", f.worktree, ...ident, "commit", "-m", "Edit from outside");
  const outside = await headOf(f);
  await f.git(...f.priv, "read-tree", outside);
  expect((await f.reconcile()).ok).toBe(true);
  expect(await privateHead(f)).toBe(outside);
});

describe("a step cut at one write boundary is finished by the next call", () => {
  const cuts = [
    "before the branch update",
    "after the branch update",
    "after the index update",
    "after the checkpoint",
  ];
  for (const cut of cuts) {
    test(cut, async () => {
      const f = await fixture();
      const old = await headOf(f);
      const commit = await commitPrivate(f, "file", "new\n", "Update the file");
      expect((await f.reconcile()).ok).toBe(true);
      const recordPath = join(f.lockDir, `codex-staging-${ID}.json`);
      const record = JSON.parse(readFileSync(recordPath, "utf8"));
      const regress = {
        branch: cut === "before the branch update" ? old : commit,
        index:
          cut === "before the branch update" || cut === "after the branch update" ? old : commit,
        checkpoint: cut === "after the checkpoint" ? commit : old,
        record: old,
      };
      await f.git("-C", f.worktree, "update-ref", `refs/heads/${BRANCH}`, regress.branch);
      await f.git("-C", f.worktree, "read-tree", regress.index);
      writeFileSync(join(f.lockDir, `codex-published-${ID}`), regress.checkpoint);
      writeFileSync(recordPath, JSON.stringify({ ...record, head: regress.record }));
      expect((await f.reconcile()).ok).toBe(true);
      expect(await headOf(f)).toBe(commit);
      expect(await privateHead(f)).toBe(commit);
      expect(await f.git("-C", f.worktree, "diff", "--cached", "--name-only")).toBe("");
      expect(await f.git(...f.priv, "diff", "--cached", "--name-only")).toBe("");
      expect(f.checkpoint()).toBe(commit);
      expect(JSON.parse(readFileSync(recordPath, "utf8")).head).toBe(commit);
      expect(readFileSync(join(f.worktree, "file"), "utf8")).toBe("new\n");
    });
  }
});

async function advanceMain(f: Fixture, file: string, text: string) {
  const other = join(f.root, `main-${Math.random().toString(16).slice(2)}`);
  await f.git("clone", "-q", f.source, other);
  await f.git("-C", other, "fetch", "-q", f.source, "refs/remotes/origin/main");
  await f.git("-C", other, "checkout", "-q", "-B", "main", "FETCH_HEAD");
  writeFileSync(join(other, file), text);
  await f.git("-C", other, "add", "--", file);
  await f.git("-C", other, ...ident, "commit", "-m", `Change ${file} on main`);
  await f.git(
    "-C",
    f.source,
    "fetch",
    "-q",
    other,
    "main:refs/remotes/origin/main",
    "--update-head-ok",
    "--force",
  );
  return f.git("-C", f.source, "rev-parse", "refs/remotes/origin/main");
}

test("a rebase onto a conflicting default branch is published, also after main moved again", async () => {
  const f = await fixture();
  const first = await commitPrivate(f, "file", "mine\n", "Edit the file");
  expect((await f.reconcile()).ok).toBe(true);
  const upstream = await advanceMain(f, "file", "theirs\n");
  expect((await f.reconcile()).ok).toBe(true);
  expect(await f.git(...f.priv, "rev-parse", "refs/remotes/origin/main")).toBe(upstream);
  const rebase = await exec({
    cmd: "git",
    args: [...f.priv, ...ident, "rebase", "origin/main"],
    cwd: f.worktree,
    env: f.env,
    // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
    timeoutMs: 10_000,
    purpose: "rebase in the private folder",
  });
  expect(rebase.exitCode).not.toBe(0);
  writeFileSync(join(f.worktree, "file"), "resolved\n");
  await f.git(...f.priv, "add", "--", "file");
  await exec({
    cmd: "git",
    args: [...f.priv, ...ident, "-c", "core.editor=true", "rebase", "--continue"],
    cwd: f.worktree,
    env: f.env,
    // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
    timeoutMs: 10_000,
    purpose: "continue the rebase",
  });
  const rebased = await privateHead(f);
  expect(rebased).not.toBe(first);
  await advanceMain(f, "other", "moved again\n");
  const done = await f.reconcile();
  expect(done).toEqual({ ok: true, value: expect.any(String) });
  expect(await headOf(f)).toBe(rebased);
  expect(f.checkpoint()).toBe(rebased);
  expect(await f.git("-C", f.worktree, "reflog", "show", BRANCH)).toContain(first.slice(0, 7));
});

test("a reset to any other commit, or to the default branch head, is refused", async () => {
  const f = await fixture();
  const kept = await commitPrivate(f, "file", "new\n", "Update the file");
  expect((await f.reconcile()).ok).toBe(true);
  const upstream = await advanceMain(f, "other", "main moved\n");
  expect((await f.reconcile()).ok).toBe(true);
  const tree = await f.git(...f.priv, "rev-parse", `${kept}^{tree}`);
  const unrelated = [];
  for (const message of ["one", "two", "three"])
    unrelated.push(await f.git(...f.priv, ...ident, "commit-tree", tree, "-m", message));
  for (const target of [upstream, ...unrelated]) {
    await f.git(...f.priv, "update-ref", `refs/heads/${BRANCH}`, target);
    const refused = await f.reconcile();
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain(kept);
    expect(await headOf(f)).toBe(kept);
    await f.git(...f.priv, "update-ref", `refs/heads/${BRANCH}`, kept);
  }
});

test("a commit that adds a submodule entry is refused, and one that keeps an entry passes", async () => {
  const f = await fixture({ submodule: true });
  const base = await headOf(f);
  writeFileSync(join(f.worktree, "file"), "changed\n");
  await f.git(...f.priv, "add", "--", "file");
  await f.git(...f.priv, ...ident, "commit", "-m", "Keep the entry");
  expect((await f.reconcile()).ok).toBe(true);
  expect(await headOf(f)).not.toBe(base);
  const kept = await headOf(f);
  await f.git(...f.priv, "update-index", "--add", "--cacheinfo", `160000,${"b".repeat(40)},second`);
  await f.git(...f.priv, ...ident, "commit", "-m", "Add an entry");
  const refused = await f.reconcile();
  expect(refused.ok).toBe(false);
  expect(await headOf(f)).toBe(kept);
});

test("each git call on the private folder goes through the sandbox with writes to it only", async () => {
  const f = await fixture();
  await commitPrivate(f, "file", "new\n", "Update the file");
  expect((await f.reconcile()).ok).toBe(true);
  expect(f.calls.length).toBeGreaterThan(0);
  for (const call of f.calls) {
    expect(call.cmd).toBe("git");
    expect(call.env?.GIT_DIR).toBe(f.directory);
  }
  for (const used of f.settings) {
    expect(used.allowWrite).toEqual([f.directory]);
    expect(used.allowedDomains).toEqual([]);
  }
});
