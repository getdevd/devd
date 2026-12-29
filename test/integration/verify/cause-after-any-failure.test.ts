import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FIX_COMMAND, SandboxRepo, TEST_FILE } from "../../helpers/sandbox-repo.ts";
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

/** Failure events of the card in the store of the sandbox home. */
function failures(repo: SandboxRepo): { step: unknown }[] {
  const store = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return store.value
      .cardEventsOfKind(CARD, "verify.full-failed")
      .map((e) => ({ step: e.data.step }));
  } finally {
    store.value.close();
  }
}

async function newTree(repo: SandboxRepo, name: string) {
  repo.write(name, "change\n");
  await repo.commitAll(`change ${name}`);
}

/** A targeted command that counts its runs and exits 1; returns the file of the count. */
async function withFailingTargeted(repo: SandboxRepo) {
  const marker = join(repo.scratch, "targeted-ran");
  const script = join(repo.scratch, "targeted.sh");
  writeFileSync(script, `#!/bin/sh\necho x >> '${marker}'\necho FAILED sandbox::probe\nexit 1\n`);
  chmodSync(script, 0o755);
  repo.config({
    verify: { targeted_cmd: `${script} {files}`, test_globs: ["test/**/*.test.ts"] },
  });
  await repo.commitFix();
  return {
    marker,
    check: repo.check({
      targeted_tests: [TEST_FILE],
      fix_check: { test_files: [TEST_FILE], command: FIX_COMMAND },
    }),
  };
}

const runs = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;

test(
  "a failed step holds the next verify on a new tree until a cause",
  async () => {
    const repo = await SandboxRepo.create();
    const { marker, check } = await withFailingTargeted(repo);
    const first = await devd(repo, ["--card", CARD, "--check", check]);
    expect(first.err).toContain("targeted-failed");
    expect(runs(marker)).toBe(1);
    expect(failures(repo).map((f) => f.step)).toEqual(["targeted-failed"]);

    await newTree(repo, "a.txt");
    const second = await devd(repo, ["--card", CARD, "--check", check]);
    expect(second.err).toContain("cause-needed");
    expect(second.err).toContain("targeted-failed");
    expect(second.err).toContain(`devd verify --card ${CARD} --cause`);
    const path = /all output: (\S+)/.exec(second.err)?.[1];
    expect(path).toBeDefined();
    expect(readFileSync(path ?? "", "utf8")).toContain("FAILED sandbox::probe");
    expect(runs(marker)).toBe(1);

    // A full verify is held on a third tree too.
    await newTree(repo, "b.txt");
    expect((await devd(repo, ["--full", "--card", CARD])).err).toContain("cause-needed");

    expect((await devd(repo, ["--card", CARD, "--cause", "the probe fails"])).code).toBe(0);
    const third = await devd(repo, ["--card", CARD, "--check", check]);
    expect(third.err).toContain("targeted-failed");
    expect(runs(marker)).toBe(2);
    expect(failures(repo)).toHaveLength(2);
  },
  SLOW,
);

test(
  "a lint failure holds nothing",
  async () => {
    const repo = await SandboxRepo.create();
    const { marker, check } = await withFailingTargeted(repo);
    repo.config({ lint: ["sh", "-c", "exit 1"] });
    const lint = await devd(repo, ["--card", CARD, "--check", check]);
    expect(lint.err).toContain("lint-failed");
    expect(failures(repo)).toHaveLength(0);
    await newTree(repo, "a.txt");
    expect((await devd(repo, ["--card", CARD, "--check", check])).err).not.toContain(
      "cause-needed",
    );
    expect(runs(marker)).toBe(0);
  },
  SLOW,
);

test(
  "a failed targeted step holds the next verify; false restores the old behaviour",
  async () => {
    for (const setting of [undefined, false]) {
      const repo = await SandboxRepo.create();
      const marker = join(repo.scratch, "targeted-ran");
      const script = join(repo.scratch, "targeted.sh");
      writeFileSync(script, `#!/bin/sh\necho x >> '${marker}'\nexit 1\n`);
      chmodSync(script, 0o755);
      repo.config({
        verify: {
          targeted_cmd: `${script} {files}`,
          test_globs: ["test/**/*.test.ts"],
          ...(setting === undefined ? {} : { cause_after_any_test_failure: setting }),
        },
      });
      await repo.commitFix();
      const check = repo.check({
        targeted_tests: [TEST_FILE],
        fix_check: { test_files: [TEST_FILE], command: FIX_COMMAND },
      });
      const first = await devd(repo, ["--card", CARD, "--check", check]);
      expect(first.err).toContain("targeted-failed");
      await newTree(repo, "a.txt");
      const second = await devd(repo, ["--card", CARD, "--check", check]);
      if (setting === undefined) {
        expect(second.err).toContain("cause-needed");
        expect(failures(repo).map((f) => f.step)).toEqual(["targeted-failed"]);
        expect(runs(marker)).toBe(1);
      } else {
        expect(second.err).toContain("targeted-failed");
        expect(failures(repo)).toHaveLength(0);
        expect(runs(marker)).toBe(2);
      }
    }
  },
  SLOW,
);
