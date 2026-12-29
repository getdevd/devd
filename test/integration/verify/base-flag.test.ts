import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { VERIFY_COUNTS } from "../../../src/cli/verify.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { gateKey } from "../../../src/verify/timed-gate.ts";
import { isInputError } from "../../../src/verify/verify.ts";
import { FIX_COMMAND, SandboxRepo, TEST_FILE } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { withoutLiveOutputLine } from "../../helpers/tmp.ts";
import { bothStages } from "../../helpers/two-stage.ts";

// Each command and each verify git call ends in milliseconds; the deadlines are kill limits that
// never fire. A verify runs about 14 git calls at 2 s and 4 commands (lint, repo test, HEAD check,
// base check) at 1 s: 32 s. The longest test makes two verifies (64 s), 5 fixture git calls at
// 10 s each (50 s) and leaves 16 s for cleanup. The sum, 130 s, is the 130 s budget.
const COMMAND_TIMEOUT_MS = 1_000;
const GIT_TIMEOUT_MS = 2_000;
const SLOW = 130_000;

async function verify(repo: SandboxRepo, extra: readonly string[]) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new SupervisedClock(1_000),
    gitTimeoutMs: GIT_TIMEOUT_MS,
    env: repo.env(),
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += withoutLiveOutputLine(t);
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
  const path = repo.check({
    fix_check: { command: FIX_COMMAND, test_files: [TEST_FILE] },
  });
  const code = await bothStages(["verify", "--card", "MOX-1", "--check", path, ...extra], deps);
  return { code, out, err };
}

function rows(repo: SandboxRepo) {
  const store = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return store.value.listVerifications();
  } finally {
    store.value.close();
  }
}

describe("devd verify --base", () => {
  test("HEAD at the base is an input error and does not count toward the verify cap", () => {
    expect(VERIFY_COUNTS["head-is-base"]).toBe(false);
    expect(isInputError({ kind: "head-is-base", base: "abc" })).toBe(true);
  });

  test(
    "a card whose fix is already on main verifies at its parent commit",
    async () => {
      const repo = await SandboxRepo.create();
      const ranLint = join(repo.scratch, "ran-lint");
      repo.config({
        command_timeout_ms: COMMAND_TIMEOUT_MS,
        lint: ["sh", "-c", `touch ${ranLint}`],
      });
      const parent = await repo.git(["rev-parse", "HEAD"]);
      await repo.commitFix();
      // Main now holds the fix, as for a card that landed long ago.
      await repo.git(["branch", "-f", "main", "fix"]);

      // HEAD is the merge base: refused before lint or any test, with the cause, and no row.
      const head = await repo.git(["rev-parse", "HEAD"]);
      const plain = await verify(repo, []);
      expect(plain.code).toBe(2);
      expect(plain.err).toContain(`HEAD is the base commit ${head.slice(0, 12)}`);
      expect(plain.err).toContain("--base");
      expect(plain.err).not.toContain("no test fails by assertion");
      const before = rows(repo).length;
      expect(before).toBe(0);
      expect(existsSync(ranLint)).toBe(false);
      // An explicit base equal to HEAD is the same case. Another verify holds the gate: the
      // refusal comes before the gate, so it does not wait for it and is not gate-busy.
      const locks = join(repo.home, ".devd", "locks");
      mkdirSync(locks, { recursive: true });
      const gate = join(locks, `verify-gate-${gateKey("", join(repo.dir, ".git"))}.lock`);
      const held = await acquireLock(gate, { timeoutMs: 0 }, { clock: new FakeClock(1_000) });
      if (!held.ok) throw new Error("could not hold the gate");
      const same = await verify(repo, ["--base", head]);
      held.value.release();
      expect(same.code).toBe(2);
      expect(same.err).toContain("HEAD is the base commit");
      expect(same.err).not.toContain("gate-busy");
      expect(rows(repo)).toHaveLength(0);
      expect(existsSync(ranLint)).toBe(false);

      const based = await verify(repo, ["--base", parent]);
      expect(based.err).toBe("");
      expect(based.code).toBe(0);
      expect(existsSync(ranLint)).toBe(true);
      const stored = rows(repo);
      expect(stored).toHaveLength(before + 1);
      const tree = await repo.git(["rev-parse", "HEAD^{tree}"]);
      expect(stored.some((r) => r.base_commit === parent && r.tree_id === tree)).toBe(true);
    },
    SLOW,
  );

  test(
    "a base that names no commit is refused with its value and stores no row",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({ command_timeout_ms: COMMAND_TIMEOUT_MS });
      await repo.commitFix();
      const res = await verify(repo, ["--base", "no-such-commit"]);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("no-such-commit");
      expect(rows(repo)).toHaveLength(0);
    },
    SLOW,
  );
});
