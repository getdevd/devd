import { expect, setDefaultTimeout, test } from "bun:test";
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
/** The longest one fixture git call may take. */
const GIT_STEP_MS = 4_000;
// The longest chain of one test: 9 fixture git calls (4 s each) and the lookup of the tag with
// two ancestry checks (3 calls, 4 s each in practice): 36 + 12 = 48 s, under this limit.
setDefaultTimeout(55_000);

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

/** One repo: the release card landed at `base`, `held` landed before the tag, `late` after it. */
async function fixture(tag: boolean) {
  const repo = tempDir();
  await git(repo, "init", "-q", "-b", "main");
  const commit = async (name: string) => {
    await git(repo, "commit", "-q", "--allow-empty", "-m", name);
    return git(repo, "rev-parse", "HEAD");
  };
  const base = await commit("release card");
  const held = await commit("merged after the release card, before the tag");
  if (tag) await git(repo, "tag", "-a", "-m", "v1.0.0", "v1.0.0");
  const late = await commit("merged after the tag");
  return { repo, base, held, late };
}

async function hqInTag() {
  const mod = await import("../../../src/cli/tick.ts").catch(() => null);
  expect(mod?.hqInTag).toBeDefined();
  if (!mod?.hqInTag) throw new Error("hqInTag is missing");
  return mod.hqInTag(
    gitRunner({
      clock: realClock,
      logger: new MemoryLogger(realClock),
      env: childEnv("/", GIT_ENV),
    }),
  );
}

test("only the landing commits that the tag holds are returned", async () => {
  const f = await fixture(true);
  const inTag = await hqInTag();
  expect(await inTag(f.repo, "1.0.0", [f.held, f.late])).toEqual([f.held]);
});

test("a repo with no tag returns null", async () => {
  const f = await fixture(false);
  const inTag = await hqInTag();
  expect(await inTag(f.repo, "1.0.0", [f.held, f.late])).toBeNull();
});
