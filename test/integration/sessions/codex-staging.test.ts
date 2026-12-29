import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { writeCodexGitWrapper } from "../../../src/sessions/codex/git-wrapper.ts";
import {
  approveCodexRebase,
  publishCodexHandoff,
  readPublishedCodexBundle,
} from "../../../src/sessions/codex/handoff.ts";
import {
  exportCodexStaging,
  openCodexShipCheckout,
  publishCodexStaging,
  rebaseCodexStaging,
} from "../../../src/sessions/codex/staging.ts";
import {
  checkCodexStagingCleanup,
  discardCodexStaging,
  openCodexStagingRecord,
} from "../../../src/sessions/codex/staging-record.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, realDeps } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

function verified<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

test("private Codex staging preserves the parent and excludes a second edit from the commit", async () => {
  const root = tempDir();
  const source = join(root, "source");
  const worktree = join(root, "assignment");
  const env = childEnv(root);
  const git = async (...args: string[]) => {
    const output = await exec({
      cmd: "git",
      args,
      cwd: root,
      env,
      // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
      timeoutMs: 5000,
      purpose: "private staging fixture",
    });
    if (output.exitCode !== 0) throw new Error(output.stderr);
    return output.stdout.trim();
  };
  await git("init", "-b", "main", source);
  writeFileSync(join(source, "first"), "old\n");
  writeFileSync(join(source, "second"), "old\n");
  await git("-C", source, "add", "--", "first", "second");
  await git(
    "-C",
    source,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "Initial files",
  );
  await git("-C", source, "worktree", "add", "-b", "devd/SBY-1", worktree);
  const base = await git("-C", worktree, "rev-parse", "HEAD");
  const macSource = join(root, "coordinator");
  await git("clone", "--no-local", "--single-branch", "--branch", "main", source, macSource);
  mkdirSync(join(macSource, ".devd"));
  writeFileSync(join(macSource, ".devd", "config.json"), "{}");
  writeFileSync(join(worktree, "second"), "shared staged change\n");
  await git("-C", worktree, "add", "--", "second");
  const sharedIndex = await git("-C", worktree, "rev-parse", "--git-path", "index");
  const sharedDiff = await git("-C", worktree, "diff", "--cached");
  const lockDir = join(root, "locks");
  const sessionId = crypto.randomUUID();
  const staged = await openCodexStagingRecord(lockDir, sessionId, worktree, realDeps(env), {
    ...env,
    GIT_INDEX_FILE: sharedIndex,
    GIT_OBJECT_DIRECTORY: join(root, "foreign-objects"),
  });
  if (!staged.ok) throw new Error(staged.error);
  const admin = await git("-C", worktree, "rev-parse", "--absolute-git-dir");
  const cleanupMarker = join(admin, "devd-codex-staging");
  expect(existsSync(cleanupMarker)).toBe(true);
  try {
    expect(staged.value.head).toBe(base);
    expect(staged.value.branch).toBe("devd/SBY-1");
    const privateGit = ["--git-dir", staged.value.directory, "--work-tree", worktree];
    expect(await git(...privateGit, "diff", "--cached")).toBe("");
    expect(await git("-C", worktree, "diff", "--cached")).toBe(sharedDiff);
    const bundlePath = join(root, "handoff.bundle");
    expect(
      await exportCodexStaging(worktree, staged.value, bundlePath, realDeps(env), env),
    ).toEqual({ ok: false, error: "private Git staging has no new commits" });
    writeFileSync(join(worktree, "first"), "staged\n");
    writeFileSync(join(worktree, "second"), "unstaged\n");
    const bin = join(lockDir, `codex-git-${sessionId}`);
    const systemGit = Bun.which("git", { PATH: env.PATH ?? "" });
    if (systemGit === null) throw new Error("Git is required");
    expect(await writeCodexGitWrapper(bin, systemGit, worktree, staged.value.directory)).toEqual({
      ok: true,
      value: undefined,
    });
    const wrappedGit = async (...args: string[]) => {
      const output = await exec({
        cmd: join(bin, "git"),
        args,
        cwd: worktree,
        env,
        // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
        timeoutMs: 5000,
        purpose: "Codex Git wrapper fixture",
      });
      if (output.exitCode !== 0) throw new Error(output.stderr);
      return output.stdout.trim();
    };
    expect(await wrappedGit("-C", source, "rev-parse", "--show-toplevel")).toBe(
      await git("-C", source, "rev-parse", "--show-toplevel"),
    );
    await wrappedGit("--no-replace-objects", "-C", worktree, "add", "--", "first");
    await wrappedGit(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Update first file",
    );
    expect(await git(...privateGit, "rev-parse", "HEAD^")).toBe(base);
    expect(
      await git(...privateGit, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"),
    ).toBe("first");
    expect(await git(...privateGit, "diff", "--name-only")).toBe("second");
    expect(await openCodexStagingRecord(lockDir, sessionId, worktree, realDeps(env), env)).toEqual(
      staged,
    );
    expect(await openCodexStagingRecord(lockDir, sessionId, source, realDeps(env), env)).toEqual({
      ok: false,
      error: "Codex staging record belongs to a different checkout",
    });
    const head = await git(...privateGit, "rev-parse", "HEAD");
    const engineerEnv = { ...env, PATH: `${bin}:${env.PATH ?? ""}` };
    expect(
      await exportCodexStaging(worktree, staged.value, bundlePath, realDeps(env), engineerEnv),
    ).toEqual({ ok: true, value: head });
    await git("-C", worktree, "bundle", "verify", bundlePath);
    expect(await git("-C", worktree, "bundle", "list-heads", bundlePath)).toBe(
      `${head} refs/heads/devd/SBY-1`,
    );
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(base);
    expect(await git("-C", source, "rev-parse", "main")).toBe(base);
    const otherAttempt = await git(
      ...privateGit,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      base,
      "-m",
      "Different attempt from the same base",
    );
    expect(
      await publishCodexStaging(
        worktree,
        staged.value,
        bundlePath,
        otherAttempt,
        realDeps(env),
        env,
      ),
    ).toEqual({ ok: false, error: "bundle does not match the authenticated handoff" });
    const handoff = join(staged.value.directory, `handoff-${head}.bundle`);
    const publish = () =>
      publishCodexHandoff(lockDir, sessionId, worktree, head, realDeps(env), env);
    symlinkSync(bundlePath, handoff);
    expect((await publish()).ok).toBe(false);
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(base);
    rmSync(handoff);
    copyFileSync(bundlePath, handoff);
    expect(await publish()).toEqual({ ok: false, error: "assigned checkout has staged changes" });
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(base);
    await git("-C", worktree, "reset", "--mixed", base);
    const indexLock = `${sharedIndex}.lock`;
    writeFileSync(indexLock, "");
    try {
      expect((await publish()).ok).toBe(false);
      expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(head);
    } finally {
      rmSync(indexLock);
    }
    expect(await publish()).toEqual({ ok: true, value: head });
    expect(await publish()).toEqual({ ok: true, value: head });
    writeFileSync(handoff, "modified after publication");
    await git("-C", source, "update-ref", "refs/remotes/origin/main", base);
    const transfer = () =>
      readPublishedCodexBundle(lockDir, sessionId, worktree, head, "main", realDeps(env), env);
    const published = await transfer();
    if (!published.ok) throw new Error(published.error);
    expect(published.value.branch).toBe(staged.value.branch);
    expect(published.value.base).toBe(base);
    const upstream = join(root, "trusted-origin.git");
    await git("init", "--bare", upstream);
    await git("-C", source, "remote", "add", "origin", upstream);
    mkdirSync(join(source, ".devd"));
    writeFileSync(join(source, ".devd", "config.json"), "{}");
    expect(
      (
        await openCodexShipCheckout(
          source,
          staged.value,
          otherAttempt,
          readFileSync(bundlePath),
          realDeps(env),
          env,
          "main",
        )
      ).ok,
    ).toBe(false);
    const hooks = join(source, "required-hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await git("-C", source, "config", "core.hooksPath", hooks);
    expect(
      await openCodexShipCheckout(
        source,
        staged.value,
        head,
        readFileSync(bundlePath),
        realDeps(env),
        env,
        "main",
      ),
    ).toEqual({
      ok: false,
      error: "Codex shipping cannot run the repository's configured pre-push hook",
    });
    expect(await git("-C", upstream, "for-each-ref", "--format=%(refname)")).toBe("");
    await git("-C", source, "config", "--unset", "core.hooksPath");
    await git("-C", source, "config", "--add", "remote.origin.pushurl", upstream);
    await git("-C", source, "config", "--add", "remote.origin.pushurl", join(source, "second.git"));
    expect(
      await openCodexShipCheckout(
        source,
        staged.value,
        head,
        readFileSync(bundlePath),
        realDeps(env),
        env,
        "main",
      ),
    ).toEqual({
      ok: false,
      error: "Codex shipping requires one push URL matching the fetch URL",
    });
    await git("-C", source, "config", "--unset-all", "remote.origin.pushurl");
    const shipping = await openCodexShipCheckout(
      source,
      staged.value,
      head,
      readFileSync(bundlePath),
      realDeps(env),
      env,
      "main",
    );
    if (!shipping.ok) throw new Error(shipping.error);
    try {
      const { cwd } = shipping.value;
      expect(await git("-C", cwd, "rev-parse", "HEAD")).toBe(head);
      expect(await git("-C", cwd, "branch", "--show-current")).toBe(staged.value.branch);
      expect(await git("-C", cwd, "remote", "get-url", "origin")).toBe(upstream);
      expect(readFileSync(join(cwd, ".devd", "config.json"), "utf8")).toBe("{}");
      expect(await git("-C", cwd, "diff", "HEAD", "--")).toBe("");
      expect(await git("-C", source, "rev-parse", "main")).toBe(base);
    } finally {
      await shipping.value.cleanup();
    }
    expect(existsSync(shipping.value.cwd)).toBe(false);
    const privateRemote = "https://example.invalid/org/repo.git";
    await git("-C", source, "remote", "set-url", "origin", privateRemote);
    await git(
      "-C",
      source,
      "config",
      "credential.https://example.invalid.helper",
      "fixture-helper",
    );
    const authenticated = await openCodexShipCheckout(
      source,
      staged.value,
      head,
      readFileSync(bundlePath),
      realDeps(env),
      env,
      "main",
    );
    if (!authenticated.ok) throw new Error(authenticated.error);
    try {
      expect(
        await git("-C", authenticated.value.cwd, "config", "--local", "--get", "credential.helper"),
      ).toBe("fixture-helper");
    } finally {
      await authenticated.value.cleanup();
    }
    copyFileSync(bundlePath, handoff);
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(head);
    expect(await git("-C", worktree, "diff", "--cached", "--name-only")).toBe("");
    expect(await git("-C", worktree, "diff", "--name-only")).toBe("second");
    expect(await git("-C", source, "rev-parse", "main")).toBe(base);
    await wrappedGit("add", "--", "second");
    await wrappedGit(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Finish review revision",
    );
    const revised = await wrappedGit("rev-parse", "HEAD");
    const revisionBundle = join(staged.value.directory, `handoff-${revised}.bundle`);
    expect(
      await exportCodexStaging(worktree, staged.value, revisionBundle, realDeps(env), env),
    ).toEqual({ ok: true, value: revised });
    expect(
      await publishCodexHandoff(lockDir, sessionId, worktree, revised, realDeps(env), env),
    ).toEqual({ ok: true, value: revised });
    expect((await transfer()).ok).toBe(false);
    expect((await publish()).ok).toBe(false);
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(revised);
    writeFileSync(join(source, "upstream"), "from default branch\n");
    await git("-C", source, "add", "upstream");
    await git(
      "-C",
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Update default branch",
    );
    const newBase = await git("-C", source, "rev-parse", "HEAD");
    const attempt = "a".repeat(64);
    const plan = { head: revised, base, upstream: newBase };
    expect(await approveCodexRebase(lockDir, sessionId, worktree, attempt, plan)).toEqual({
      ok: true,
      value: undefined,
    });
    await wrappedGit("config", "user.name", "Fixture");
    await wrappedGit("config", "user.email", "fixture@example.invalid");
    const rebased = await rebaseCodexStaging(
      worktree,
      staged.value,
      plan,
      realDeps(env),
      engineerEnv,
    );
    if (!rebased.ok) throw new Error(rebased.error);
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(revised);
    const replacement = join(staged.value.directory, `handoff-${rebased.value}.bundle`);
    expect(
      await exportCodexStaging(worktree, staged.value, replacement, realDeps(env), engineerEnv),
    ).toEqual({ ok: true, value: rebased.value });
    const publishReplacement = (hash: string) =>
      publishCodexHandoff(lockDir, sessionId, worktree, rebased.value, realDeps(env), env, hash);
    expect((await publishReplacement("b".repeat(64))).ok).toBe(false);
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(revised);
    expect(await publishReplacement(attempt)).toEqual({ ok: true, value: rebased.value });
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(rebased.value);
    expect(await git("-C", worktree, "merge-base", "main", "HEAD")).toBe(newBase);
    expect(
      (
        await publishCodexHandoff(
          lockDir,
          sessionId,
          worktree,
          revised,
          realDeps(env),
          env,
          attempt,
        )
      ).ok,
    ).toBe(false);
    const displaced = `${staged.value.directory}.displaced`;
    renameSync(staged.value.directory, displaced);
    expect(await openCodexStagingRecord(lockDir, sessionId, worktree, realDeps(env), env)).toEqual({
      ok: false,
      error: "private Git staging could not be recovered for this session",
    });
    renameSync(displaced, staged.value.directory);
    const discard = () => discardCodexStaging(lockDir, sessionId, worktree);
    expect(await discard()).toEqual({ ok: false, error: "the assigned worktree still exists" });
    const checkCleanup = () =>
      checkCodexStagingCleanup(lockDir, sessionId, worktree, realDeps(env), env);
    const original = readFileSync(join(worktree, "first"));
    writeFileSync(join(worktree, "first"), "change only in private index\n");
    await wrappedGit("add", "--", "first");
    writeFileSync(join(worktree, "first"), original);
    expect(await git("-C", worktree, "status", "--porcelain")).toBe("");
    expect((await checkCleanup()).ok).toBe(false);
    expect(existsSync(worktree)).toBe(true);
    expect(await wrappedGit("diff", "--cached", "--name-only")).toBe("first");
    await wrappedGit("reset", "HEAD", "--", "first");
    expect(await checkCleanup()).toEqual({ ok: true, value: undefined });
    const branchRef = join(staged.value.directory, "refs", "heads", staged.value.branch);
    writeFileSync(branchRef, `${revised}\n`);
    await git("-C", source, "worktree", "remove", "--force", worktree);
    expect(existsSync(cleanupMarker)).toBe(false);
    expect(await discard()).toEqual({
      ok: false,
      error: "private Git has a revision outside the published checkpoint",
    });
    expect(existsSync(staged.value.directory)).toBe(true);
    writeFileSync(branchRef, `${rebased.value}\n`);
    expect(await discard()).toEqual({ ok: true, value: undefined });
    expect(await discard()).toEqual({ ok: true, value: undefined });
    expect(existsSync(staged.value.directory)).toBe(false);
    expect(existsSync(bin)).toBe(false);
    expect(existsSync(join(lockDir, `codex-staging-${sessionId}.json`))).toBe(false);
    expect(existsSync(join(lockDir, `codex-published-${sessionId}`))).toBe(false);
    expect(existsSync(join(lockDir, `codex-rebase-${sessionId}`))).toBe(false);
    expect(existsSync(join(lockDir, `codex-bundle-${sessionId}-${rebased.value}`))).toBe(false);
    // A replacement session starts from a published commit the coordinator never received.
    await git("-C", source, "worktree", "add", worktree, staged.value.branch);
    await git("-C", source, "update-ref", "refs/remotes/origin/main", newBase);
    await expect(git("-C", macSource, "cat-file", "-t", rebased.value)).rejects.toThrow();
    await expect(git("-C", macSource, "cat-file", "-t", newBase)).rejects.toThrow();
    const replacementId = crypto.randomUUID();
    const resumed = verified(
      await openCodexStagingRecord(lockDir, replacementId, worktree, realDeps(env), env),
    );
    expect(resumed.head).toBe(rebased.value);
    writeFileSync(join(worktree, "replacement"), "replacement session\n");
    const resumedGit = ["--git-dir", resumed.directory, "--work-tree", worktree];
    await git(...resumedGit, "add", "replacement");
    await git(
      ...resumedGit,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Replacement session revision",
    );
    const resumedHead = await git(...resumedGit, "rev-parse", "HEAD");
    const upload = join(resumed.directory, `handoff-${resumedHead}.bundle`);
    expect(await exportCodexStaging(worktree, resumed, upload, realDeps(env), env)).toEqual({
      ok: true,
      value: resumedHead,
    });
    expect(
      await publishCodexHandoff(lockDir, replacementId, worktree, resumedHead, realDeps(env), env),
    ).toEqual({ ok: true, value: resumedHead });
    const downloadable = verified(
      await readPublishedCodexBundle(
        lockDir,
        replacementId,
        worktree,
        resumedHead,
        "main",
        realDeps(env),
        env,
      ),
    );
    expect(downloadable.base).toBe(newBase);
    expect(
      await openCodexShipCheckout(
        macSource,
        { branch: resumed.branch, head: resumed.head },
        resumedHead,
        readFileSync(upload),
        realDeps(env),
        env,
        "main",
      ),
    ).toEqual({ ok: false, error: "Codex shipping base is outside the default branch" });

    const received = verified(
      await openCodexShipCheckout(
        macSource,
        { branch: downloadable.branch, head: downloadable.base },
        resumedHead,
        downloadable.bytes,
        realDeps(env),
        env,
        "main",
      ),
    );
    try {
      expect(await git("-C", received.cwd, "rev-parse", "HEAD^")).toBe(rebased.value);
      expect(readFileSync(join(received.cwd, "replacement"), "utf8")).toBe("replacement session\n");
      expect(await git("-C", macSource, "rev-parse", "HEAD")).toBe(base);
    } finally {
      await received.cleanup();
    }
  } finally {
    rmSync(staged.value.directory, { recursive: true, force: true });
  }
});
