import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { storeReview } from "../../helpers/ship-repo.ts";
import { withoutLiveOutputLine } from "../../helpers/tmp.ts";

const CARD = "MOX-9";
const SLOW = 40 * 60_000;

function depsOf(repo: SandboxRepo, sink: { out: string; err: string }): CliDeps {
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  return {
    clock: new FakeClock(1_000),
    env: repo.env(),
    cwd: repo.dir,
    out: (t) => {
      sink.out += t;
    },
    err: (t) => {
      sink.err += withoutLiveOutputLine(t);
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
  };
}

async function devd(repo: SandboxRepo, args: string[]) {
  const sink = { out: "", err: "" };
  const code = await main(["verify", ...args], depsOf(repo, sink));
  return { code, ...sink };
}

/** Stage 1 and a PASS review for the current tree, then one full run. */
async function fullRun(repo: SandboxRepo, check: string) {
  expect((await devd(repo, ["--card", CARD, "--check", check])).code).toBe(0);
  const base = await repo.git(["merge-base", "HEAD", "main"]);
  const tree = await repo.git(["rev-parse", "HEAD^{tree}"]);
  const store = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!store.ok) throw new Error(store.error.kind);
  try {
    storeReview(store.value, CARD, { base, tree }, "PASS");
  } finally {
    store.value.close();
  }
  return devd(repo, ["--full", "--card", CARD]);
}

const lines = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;

test(
  "a failed full run is not repeated on the same tree until a cause is recorded",
  async () => {
    const repo = await SandboxRepo.create();
    const marker = join(repo.scratch, "ran");
    repo.config({
      test: ["sh", "-c", `echo x >> '${marker}'; exit 1`],
      verify: { cause_after_any_test_failure: false },
    });
    const check = repo.check({ no_behaviour: "a refactor" });
    const first = await fullRun(repo, check);
    expect(first.err).toContain("tests-failed");
    expect(lines(marker)).toBe(1);

    const second = await devd(repo, ["--full", "--card", CARD]);
    expect(second.code).toBe(1);
    expect(second.err).toContain(
      `the full tests already failed on tree ${(await repo.git(["rev-parse", "HEAD^{tree}"])).slice(0, 12)}; find the cause, then record it with devd verify --card ${CARD} --cause "<cause>"`,
    );
    expect(second.err).toContain("cause-needed; counted: no");
    expect(lines(marker)).toBe(1);

    const cause = await devd(repo, ["--card", CARD, "--cause", "terraform tests time out"]);
    expect(cause.code).toBe(0);
    expect(cause.out).toContain(`verify ${CARD}: cause recorded for tree `);
    expect((await devd(repo, ["--full", "--card", CARD])).err).toContain("tests-failed");
    expect(lines(marker)).toBe(2);

    const third = await devd(repo, ["--full", "--card", CARD]);
    expect(third.err).toContain("cause-needed");
    expect(lines(marker)).toBe(2);

    // A new tree runs without a cause.
    repo.write("note.txt", "change\n");
    await repo.commitAll("change the tree");
    const fresh = await fullRun(repo, check);
    expect(fresh.err).toContain("tests-failed");
    expect(lines(marker)).toBe(3);
  },
  SLOW,
);

test("--cause refuses other flags and an empty text", async () => {
  const repo = await SandboxRepo.create();
  for (const extra of [["--check", "c.json"], ["--full"], ["--base", "main"], ["--reset", CARD]]) {
    const res = await devd(repo, ["--card", CARD, "--cause", "x", ...extra]);
    expect(res.code).not.toBe(0);
  }
  const empty = await devd(repo, ["--card", CARD, "--cause", " "]);
  expect(empty.code).not.toBe(0);
  expect(empty.err).toContain("--cause is empty");
});
