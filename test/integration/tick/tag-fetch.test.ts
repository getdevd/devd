import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { MemoryLogger } from "../../../src/core/log.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const GIT_STEP_MS = 4_000;
// Every git call, fixture or lookup, is capped at GIT_STEP_MS. The longest test makes 14 calls
// (8 fixture, tag list, 4 lookup, status): 56 s, under this limit and under budget_s.
setDefaultTimeout(58_000);

const git = async (cwd: string, ...args: string[]) => {
  const res = await exec({
    cmd: "git",
    args,
    purpose: "test: fixture git",
    timeoutMs: GIT_STEP_MS,
    cwd,
    env: childEnv(cwd, GIT_ENV),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
};

/** A remote and a clone of it; `tagAt` names where the tag `v1.0.0` is made, if anywhere. */
async function pair(tagAt: "none" | "remote-at-commit" | "remote-before-commit") {
  const remote = tempDir();
  await git(remote, "init", "-q", "-b", "main");
  await git(remote, "commit", "-q", "--allow-empty", "-m", "first");
  const clone = tempDir();
  await git(clone, "clone", "-q", remote, ".");
  await git(remote, "commit", "-q", "--allow-empty", "-m", "landed");
  const commit = await git(remote, "rev-parse", "HEAD");
  await git(clone, "fetch", "-q", "--no-tags");
  await git(clone, "merge", "-q", "--ff-only", "origin/main");
  // The tag is made after the clone synced, so the clone lacks it.
  if (tagAt === "remote-before-commit")
    await git(remote, "tag", "-a", "-m", "v", "v1.0.0", "HEAD~1");
  if (tagAt === "remote-at-commit") await git(remote, "tag", "-a", "-m", "v", "v1.0.0", commit);
  return { clone, commit };
}

async function lookup(clone: string, commit: string) {
  const mod = await import("../../../src/cli/tick.ts").catch(() => null);
  expect(mod?.hqInTag).toBeDefined();
  if (!mod?.hqInTag) throw new Error("hqInTag is missing");
  const run = gitRunner({
    clock: realClock,
    logger: new MemoryLogger(realClock),
    env: childEnv("/", GIT_ENV),
  });
  const inTag = mod.hqInTag((req) => run({ ...req, timeoutMs: GIT_STEP_MS }));
  return inTag(clone, "1.0.0", [commit]);
}

test("a tag only the remote has is fetched and holds the commit", async () => {
  const f = await pair("remote-at-commit");
  expect(await git(f.clone, "tag", "--list")).toBe("");
  expect(await lookup(f.clone, f.commit)).toEqual([f.commit]);
  expect(await git(f.clone, "status", "--porcelain")).toBe("");
});

test("a tag missing on both sides gives null, so the state is unknown", async () => {
  const f = await pair("none");
  expect(await lookup(f.clone, f.commit)).toBeNull();
  expect(await git(f.clone, "status", "--porcelain")).toBe("");
  expect(existsSync(f.clone)).toBe(true);
});

test("a present tag that lacks the commit gives an empty list", async () => {
  const f = await pair("remote-before-commit");
  expect(await lookup(f.clone, f.commit)).toEqual([]);
});
