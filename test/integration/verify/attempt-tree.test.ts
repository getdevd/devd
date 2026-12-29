import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("MOX-1");

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

/** Runs git in `cwd`; each call has a 5 s deadline, which only cuts a hung child. */
async function git(cwd: string, args: string[]): Promise<string> {
  const res = await exec({
    cmd: "git",
    args,
    purpose: "test: fixture git",
    // hygiene-allow real-deadline: git ends in well under a second; the deadline only cuts a hung child.
    timeoutMs: 5_000,
    cwd,
    env: childEnv(cwd, GIT_ENV),
  });
  expect(res.exitCode).toBe(0);
  return res.stdout.trim();
}

async function attemptEvent(cwd: string) {
  const home = tempDir("attempt-tree-home-");
  const clock = new SupervisedClock(1_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const checkPath = join(home, "check.json");
  writeFileSync(checkPath, JSON.stringify({ no_behaviour: "a docs change" }));
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  expect(verifyCard).toBeDefined();
  try {
    const outcome = await verifyCard(
      { card: CARD, cwd, checkPath },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
        // hygiene-allow real-deadline: the git calls of verify end at once; the deadline only cuts a hung child.
        gitTimeoutMs: 5_000,
      },
    );
    const event = store.value.eventsOfKind("verify.attempt")[0];
    return { outcome, data: event?.data };
  } finally {
    store.value.close();
  }
}

describe("the verify.attempt event carries the tree", () => {
  test("a repo whose config is missing still records HEAD's tree", async () => {
    const repo = tempDir("attempt-tree-repo-");
    await git(repo, ["init", "-q"]);
    writeFileSync(join(repo, "a.txt"), "a");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-q", "-m", "first"]);
    const tree = await git(repo, ["rev-parse", "HEAD^{tree}"]);
    const { outcome, data } = await attemptEvent(repo);
    expect(outcome.error?.kind).toBe("repo-config");
    expect(tree).toMatch(/^[0-9a-f]{40}$/);
    expect(data?.tree).toBe(tree);
    expect(data?.outcome).toBe("failed");
  });

  test("a directory outside git records a null tree", async () => {
    const dir = tempDir("attempt-tree-none-");
    const { data } = await attemptEvent(dir);
    expect(data).toBeDefined();
    expect(data?.tree).toBeNull();
  });
});
