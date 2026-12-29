/** A landing newer than the pass's head read is not called undeployable: real git origin, real head read. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as tickCli from "../../../src/cli/tick.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { gitIn, gitRunnerIn } from "../../helpers/git-in.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { world } from "../../helpers/verify-landed-world.ts";

setDefaultTimeout(60_000);

/**
 * A landed walk over a real git origin: the project repo is a clone of a bare origin with one
 * commit on `main`. Each pass builds the git seams again, as a tick does, so the head of a pass
 * is read once. `lsRemotes` counts the `ls-remote` calls of each pass.
 */
async function undeployableRig() {
  const w = world("none");
  const repo = w.ctx.config.projects?.p?.repo ?? "";
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      default_branch: "main",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
      release: { mode: "auto", staging_command: ["deploy"], after_commits: 100 },
    }),
  );
  const origin = join(tempDir(), "origin.git");
  await gitIn(repo, "init", "-q", "-b", "main");
  await gitIn(repo, "init", "-q", "--bare", "-b", "main", origin);
  await gitIn(repo, "remote", "add", "origin", origin);
  const first = await commit("first");
  await gitIn(repo, "push", "-q", "origin", "main");
  /** A commit on a side branch of the project repo, pushed to a branch that is not `main`. */
  async function commit(message: string): Promise<string> {
    await gitIn(repo, "commit", "-q", "--allow-empty", "-m", message);
    return gitIn(repo, "rev-parse", "HEAD");
  }
  const lsRemotes: number[] = [];
  const counting: GitRunner = (req) => {
    if (req.args[0] === "ls-remote") lsRemotes[lsRemotes.length - 1] = (lsRemotes.at(-1) ?? 0) + 1;
    return gitRunnerIn(req);
  };
  /** Builds the seams of a new pass, as the tick does. */
  const seams = () => {
    lsRemotes.push(0);
    Object.assign(w.ctx.seams, {
      head: tickCli.hqHead(counting),
      descends: tickCli.hqDescends(counting),
      fetchOrigin: tickCli.hqFetchOrigin(counting),
      commitsAfter: async () => 0,
    });
  };
  const pass = async (between?: () => Promise<void>) => {
    seams();
    w.store.beginPass("p");
    await between?.();
    await w.run();
    await blockerPass(w.ctx);
    w.store.endPass("p");
  };
  /** A new commit on `main` of the origin, or, with `branch`, on a branch of it. */
  const push = async (branch = "main") => {
    await gitIn(repo, "checkout", "-q", "-B", branch, "main");
    const sha = await commit(`on ${branch}`);
    await gitIn(repo, "push", "-q", "-f", "origin", `${branch}:${branch}`);
    await gitIn(repo, "checkout", "-q", "main");
    return sha;
  };
  w.store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "c" });
  w.engineer();
  return { w, repo, first, pass, push, lsRemotes, gitIn: (...a: string[]) => gitIn(repo, ...a) };
}

test("C1: a commit pushed after the head read gets no verdict and no blocker", async () => {
  const t = await undeployableRig();
  let landed = "";
  await t.pass(async () => {
    // The pass reads the head first; then the commit is merged and its landing stored.
    const head = await t.w.ctx.seams.head?.(t.repo, "main");
    expect(head?.commit).toBe(t.first);
    landed = await t.push();
    t.w.land(landed);
  });
  expect(landed).not.toBe(t.first);
  expect(t.w.store.eventsOfKind("verify.undeployable")).toHaveLength(0);
  expect(t.w.store.listBlockers()).toHaveLength(0);
  // The walk went on to its normal wait for the release.
  expect(t.w.store.eventsOfKind("verify.waits").length).toBeGreaterThan(0);
});
