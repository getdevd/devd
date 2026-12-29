import { expect, setDefaultTimeout, test } from "bun:test";
import { hqInTag } from "../../../src/cli/tick.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { UNKNOWN_WINDOW_VAR } from "../../../src/tick/verify-landed.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { world } from "../../helpers/verify-landed-world.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const GIT_STEP_MS = 4_000;
setDefaultTimeout(40_000);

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

/** A real remote and clone. The commit has landed; the tag of the installed version is not yet there. */
async function fixture() {
  const remote = tempDir();
  await git(remote, "init", "-q", "-b", "main");
  await git(remote, "commit", "-q", "--allow-empty", "-m", "first");
  const clone = tempDir();
  await git(clone, "clone", "-q", remote, ".");
  await git(remote, "commit", "-q", "--allow-empty", "-m", "landed");
  const commit = await git(remote, "rev-parse", "HEAD");
  await git(clone, "fetch", "-q", "--no-tags");
  return { remote, clone, commit };
}

/** The tick rule over real git: the seam of a pass is made new for each pass, as the real tick does. */
function realTagSeam(clone: string) {
  const run = gitRunner({
    clock: realClock,
    logger: new MemoryLogger(realClock),
    env: childEnv("/", GIT_ENV),
  });
  const inTag = hqInTag((req) => run({ ...req, timeoutMs: GIT_STEP_MS }));
  // The world names a scratch folder as the repo: the lookup runs in the clone.
  return (_repo: string, version: string, commits: readonly string[]) =>
    inTag(clone, version, commits);
}

test("an installed version whose tag appears later starts the verifier, and a tag that never comes alarms once", async () => {
  const f = await fixture();
  // The seam of a pass is made new for each pass, as the real tick does; `current` holds it.
  let current = realTagSeam(f.clone);
  const w = world(f.commit, { name: "devd", installed: true }, undefined, undefined, {
    version: "1.0.0",
    env: { [UNKNOWN_WINDOW_VAR]: "120000" },
    inTag: (...a) => current(...a),
  });
  w.engineer();
  w.land(f.commit);

  // Before: the tag is absent, the read says unknown and the card waits with nobody told.
  current = realTagSeam(f.clone);
  await w.run();
  expect(w.spawned).toHaveLength(0);
  expect(w.errors().join("\n")).toContain("(unknown)");
  console.log("BEFORE", w.errors().at(-1));

  // The window ends: one tell to the EM naming the card, the commit and the error.
  for (let i = 0; i < 4; i++) {
    w.clock.advance(60_000);
    current = realTagSeam(f.clone);
    await w.run();
  }
  const em = w.store.listBlockers().map((b) => ["", "em", b.detail]);
  expect(em).toHaveLength(1);
  console.log("TELL", em[0]?.[2]);
  expect(em[0]?.[2]).toContain(f.commit);
  expect(em[0]?.[2]).toContain("v1.0.0");

  // After: the tag is published; the next pass starts the verifier and sends no second tell.
  await git(f.remote, "tag", "-a", "-m", "v", "v1.0.0", f.commit);
  w.clock.advance(60_000);
  current = realTagSeam(f.clone);
  await w.run();
  expect(w.spawned).toHaveLength(1);
  expect(w.store.listBlockers()).toHaveLength(1);
  console.log("AFTER verifier spawned:", w.spawned.length);
});
