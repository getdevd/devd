import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { realClock } from "../../helpers/race.ts";
import { ShipRepo } from "../../helpers/ship-repo.ts";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HQ = { host: "hq.example", user: "devd", key: "/k" };
const FAKE_ORIGIN = "https://login.invalid/origin.git";

/**
 * A worker with a gone Engineer of reopened card A-1, whose clone names an origin that git
 * reaches only through a rule in the git config of HOME (as a credential helper is). The
 * rule is written to HOME only when `login` is true.
 */
async function worker(login: boolean) {
  const repo = await ShipRepo.create();
  await repo.git(["checkout", "-q", "main"]);
  await repo.git(["branch", "-D", "devd/A-1"]);
  await repo.git(["remote", "set-url", "origin", FAKE_ORIGIN]);
  if (login)
    writeFileSync(
      join(repo.home, ".gitconfig"),
      `[url "${repo.remote}"]\n\tinsteadOf = ${FAKE_ORIGIN}\n`,
    );
  writeRepoConfig(repo.dir);
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(
    join(repo.home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { p1: { repo: repo.dir } },
      hq: HQ,
    }),
  );
  const cwd = join(repo.dir, ".devd", "worktrees", "A-1");
  const opened = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd,
    status: "gone",
    started_at: 1_000,
  });
  opened.value.close();
  // A commit the clone has not fetched.
  const tip = await repo.moveMain("LATER.md", "pushed after the clone\n");
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(5_000),
    env: { HOME: repo.home },
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: runner.factory(),
    git: (d) => gitRunner({ ...d, clock: realClock }),
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => JSON.stringify({ session_id: ID, message: "go on", reopened: true }),
  };
  async function resume() {
    const code = await main(["worker", "resume"], deps);
    return { code, reply: z.record(z.string(), z.unknown()).parse(JSON.parse(out)) };
  }
  return { repo, cwd, tip, runner, resume };
}

test("a worker resume uses the git login in HOME to fetch for a remade worktree", async () => {
  const w = await worker(true);
  expect(existsSync(w.cwd)).toBe(false);
  const res = await w.resume();
  expect(res.reply.result).toBe("resumed");
  expect(await w.repo.gitIn(w.cwd, ["rev-parse", "HEAD"])).toBe(w.tip);
  expect(w.runner.resumes).toHaveLength(1);
});

test("a worker resume with no git login in HOME is refused with the failed fetch", async () => {
  const w = await worker(false);
  const res = await w.resume();
  expect(res.reply.result).toBe("failed");
  expect(String(res.reply.reason)).toContain("fetch");
  expect(existsSync(w.cwd)).toBe(false);
  expect(w.runner.resumes).toHaveLength(0);
});
