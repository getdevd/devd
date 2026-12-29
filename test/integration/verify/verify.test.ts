import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { type Cancel, type Clock, FakeClock } from "../../../src/core/clock.ts";
import { loadRepoConfig, repoConfigPath } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { LogRecord, MemoryLogger } from "../../../src/core/log.ts";
import { Store, type VerificationRow } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { baseRun, VerifyResult } from "../../../src/verify/verify.ts";
import { exec } from "../../helpers/cli.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import {
  FIX_COMMAND,
  ID_NEG,
  ID_TWO,
  REPORT,
  SandboxRepo,
  TEST_FILE,
} from "../../helpers/sandbox-repo.ts";
import { ShipRepo } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { withoutLiveOutputLine } from "../../helpers/tmp.ts";
import { bothStages } from "../../helpers/two-stage.ts";

const CARD = "MOX-1";
const SLOW = 60_000;
/**
 * Worst case, not typical: every child process has its own 60 s deadline and the test
 * outlives them in sequence. Counted per path: 10 git calls in the fixture setup, 14 in
 * verify (checkout, worktree add and remove, prune and the rest), 4 commands (lint, repo
 * test, base check, HEAD check) and 1 worktree listing: 29 deadlines. 40 adds room for
 * the checks the tests run and for overhead.
 */
const CHILD_DEADLINE_MS = 60_000;
const SEQUENTIAL_CHILDREN = 29;
const SLOW_FIXTURE = (SEQUENTIAL_CHILDREN + 11) * CHILD_DEADLINE_MS;

/** A clock that moves 5 ms each time it is read, so durations are not all zero. */
class TickingClock extends SupervisedClock {
  override now(): number {
    this.advance(5);
    return super.now();
  }
}

/** Counts reads. The first check command's timer, after the gate holder's, reads it 10 000 times. */
class CountingClock extends SupervisedClock {
  reads = 0;
  #held = false;
  #stubbed = false;

  override now(): number {
    this.reads++;
    return super.now();
  }

  override timer(ms: number, fn: () => void): Cancel {
    if (ms === 48_000) this.#held = true;
    else if (this.#held && !this.#stubbed) {
      this.#stubbed = true;
      for (let i = 0; i < 10_000; i++) this.now();
    }
    return super.timer(ms, fn);
  }
}

async function verify(
  repo: SandboxRepo,
  check: string,
  card = CARD,
  cwd = repo.dir,
  setup: { clock?: Clock; full?: boolean } = {},
) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: setup.clock ?? new TickingClock(1_000),
    env: repo.env(),
    cwd,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += withoutLiveOutputLine(t);
    },
    which: () => null,
    tracker: () => {
      throw new Error("devd verify never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("devd verify never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  };
  const argv = setup.full
    ? ["verify", "--full", "--card", card]
    : ["verify", "--card", card, "--check", check];
  const code = await bothStages(argv, deps);
  return { code, out, err };
}

function withStore<T>(repo: SandboxRepo, fn: (store: Store) => T): T {
  const store = Store.open(join(repo.home, ".devd", "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return fn(store.value);
  } finally {
    store.value.close();
  }
}

function rows(repo: SandboxRepo): VerificationRow[] {
  return withStore(repo, (s) => s.listVerifications());
}

function resultOf(row: VerificationRow | undefined | null) {
  if (row === undefined || row === null) throw new Error("no stored result");
  return VerifyResult.parse(row.result);
}

const VerifyLog = z.object({
  kind: z.literal("verify"),
  card: z.string(),
  attempt: z.number(),
  outcome: z.enum(["passed", "failed", "inconclusive"]),
  duration_ms: z.number(),
  error_code: z.string().nullable(),
});

function verifyLog(repo: SandboxRepo) {
  const path = join(repo.home, ".devd", "devd.log");
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((l) => {
      const { at: _at, ...record } = JSON.parse(l);
      return LogRecord.parse(record);
    })
    .filter((r) => r.kind === "verify")
    .map((r) => VerifyLog.parse(r));
}

const fixCheck = (command: readonly string[] = FIX_COMMAND) => ({
  fix_check: { command, test_files: [TEST_FILE] },
});

/** Commits a change that adds no test: each test of the fix check passes on the base. */
async function commitNoFix(repo: SandboxRepo): Promise<void> {
  repo.write("note.txt", "no fix\n");
  await repo.commitAll("a change with no fix");
}

/** A fix-check command whose report, on the base and on HEAD, holds one passing test. */
const ALL_PASS: readonly string[] = [
  "sh",
  "-c",
  `echo '<testsuite name="${TEST_FILE}"><testcase name="adds zero"/></testsuite>' > ${REPORT}`,
];

async function keys(repo: SandboxRepo) {
  return {
    base: await repo.git(["merge-base", "HEAD", "main"]),
    tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
  };
}

async function worktreeCount(repo: SandboxRepo): Promise<number> {
  const list = await repo.git(["worktree", "list", "--porcelain"]);
  return list.split("\n").filter((l) => l.startsWith("worktree ")).length;
}

describe("devd verify: proof of a real fix", () => {
  test(
    "a check file with no ids passes on the tests that fail by assertion on the base and pass on HEAD; the result is stored by card, base and tree",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const res = await verify(repo, repo.check(fixCheck()));
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      const { base, tree } = await keys(repo);
      expect(res.out).toStartWith(
        `verify ${CARD}: passed: fix check, 2 test(s) fail on base ${base.slice(0, 12)} and pass on tree ${tree.slice(0, 12)}\n`,
      );
      expect(res.out).toContain("gate wait");
      const row = withStore(repo, (s) =>
        s.getVerification(CardId.parse(CARD), base, tree, "static"),
      );
      expect(row?.passed).toBe(true);
      const result = resultOf(row);
      expect(result).toMatchObject({
        card_id: CARD,
        base_commit: base,
        tree_id: tree,
        head_commit: await repo.git(["rev-parse", "HEAD"]),
        passed: true,
        error_code: null,
        class: "fix_check",
        reason: null,
      });
      expect(readFileSync(repo.check(fixCheck()), "utf8")).not.toContain("test_ids");
      expect<unknown>(result.fix_check).toEqual({ command: FIX_COMMAND, test_files: [TEST_FILE] });
      // The test that passes on the base is in the report and is not a proving test.
      expect(result.base_outcomes).toEqual({
        [ID_TWO]: "assertion-failure",
        [ID_NEG]: "assertion-failure",
      });
      expect(result.head_outcomes).toEqual({ [ID_TWO]: "passed", [ID_NEG]: "passed" });
      // The temporary base checkout is gone, and so is its worktree entry.
      expect(await worktreeCount(repo)).toBe(1);
    },
    SLOW,
  );

  test(
    "a check whose tests all pass on the base is refused, and the failed result is stored",
    async () => {
      const repo = await SandboxRepo.create();
      await commitNoFix(repo);
      const res = await verify(repo, repo.check(fixCheck()));
      expect(res.code).toBe(1);
      expect(res.err).toContain("passes-on-base");
      expect(res.err).toContain(
        "no test fails by assertion on the base commit, so the tests prove no fix (1 test(s) in the base report)\n",
      );
      const { base, tree } = await keys(repo);
      const row = withStore(repo, (s) =>
        s.getVerification(CardId.parse(CARD), base, tree, "static"),
      );
      expect(row?.passed).toBe(false);
      expect(resultOf(row).error_code).toBe("passes-on-base");
      expect(await worktreeCount(repo)).toBe(1);
    },
    SLOW,
  );
});

describe("devd verify: a fix check that proves nothing is refused", () => {
  test(
    "a fix check that passes on the base commit is refused",
    async () => {
      const repo = await SandboxRepo.create();
      await commitNoFix(repo);
      const res = await verify(repo, repo.check(fixCheck()));
      expect(res.code).toBe(1);
      expect(res.err).toContain("passes-on-base");
      expect(res.err).toContain("stage 1 (static); side: base");
      expect(res.err).toContain("counted: yes; failed 1");
      expect(res.err).toContain("next: correct the issue and rerun verification");
      expect(res.out).toBe("");
    },
    SLOW,
  );

  test(
    "a test that throws on the base is no proof and is counted",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      // Start at failure count 1, as after one counted verify.
      withStore(repo, (s) => {
        const { admitted } = s.admitVerify(CardId.parse(CARD));
        expect(admitted).not.toBeNull();
        if (admitted !== null) s.settleVerify(CardId.parse(CARD), admitted, true);
      });
      const failures = () => withStore(repo, (s) => s.verifyBudget(CardId.parse(CARD)).failures);
      expect(failures()).toBe(1);
      // On the base the module is missing, so `mod` is null and the access throws a TypeError.
      repo.write("src/obj.ts", "export const obj = { y: 1 };\n");
      repo.write(
        "test/throws.test.ts",
        'import { expect, test } from "bun:test";\n\ntest("throws", async () => {\n  const mod = await import("../src/obj.ts").catch(() => null);\n  expect((mod as { obj: { y: number } }).obj.y).toBe(1);\n});\n',
      );
      await repo.commitAll("add a test that throws");
      const id = "test/throws.test.ts > throws";
      const command = [...FIX_COMMAND.slice(0, -1), "test/throws.test.ts"];
      const res = await verify(
        repo,
        repo.check({
          fix_check: { command, test_files: ["test/throws.test.ts"] },
        }),
      );
      expect(res.code).toBe(1);
      expect(res.err).toContain("no-proof (unrelated-failure, base)");
      expect(res.err).toContain("the report has unrelated failures: 1; suite problems: 0");
      expect(res.err).toContain(`unrelated base failures:\n  ${id}`);
      expect(res.err).toContain("counted: yes; failed 2");
      expect(failures()).toBe(2);
    },
    SLOW_FIXTURE,
  );

  test(
    "a base run that fails on a missing import is refused as no proof",
    async () => {
      const repo = await SandboxRepo.create();
      // The test imports a module that only exists on HEAD: on the base it cannot load.
      repo.write("src/mul.ts", "export const mul = (a: number, b: number): number => a * b;\n");
      repo.write(
        "test/mul.test.ts",
        'import { expect, test } from "bun:test";\nimport { mul } from "../src/mul.ts";\n\ntest("multiplies", () => {\n  expect(mul(2, 3)).toBe(6);\n});\n',
      );
      await repo.commitAll("add mul");
      const command = [...FIX_COMMAND.slice(0, -1), "test/mul.test.ts"];
      const res = await verify(
        repo,
        repo.check({
          fix_check: {
            command,
            test_files: ["test/mul.test.ts"],
          },
        }),
      );
      expect(res.code).toBe(1);
      expect(res.err).toContain("no-proof");
      // Bun writes no report when no test file loads; with a report, the id would be missing.
      expect(res.err).toContain("no-proof (absent-report, base)");
      expect(await worktreeCount(repo)).toBe(1);
    },
    SLOW,
  );

  test(
    "declared assertion failures do not count when the same base report has an unrelated import error",
    async () => {
      const repo = await SandboxRepo.create();
      // On main the helper module does not exist yet, so this file's setup fails to import it.
      await repo.git(["checkout", "-q", "main"]);
      repo.write(
        "test/helper.test.ts",
        'import { beforeAll, expect, test } from "bun:test";\n\nbeforeAll(async () => {\n  await import("../src/helper.ts");\n});\n\ntest("uses the helper", () => {\n  expect(1).toBe(1);\n});\n',
      );
      await repo.commitAll("a test that needs a helper");
      await repo.git(["checkout", "-q", "-B", "fix"]);
      repo.write("src/helper.ts", "export const helper = 1;\n");
      await repo.commitFix();
      const res = await verify(repo, repo.check(fixCheck([...FIX_COMMAND, "test/helper.test.ts"])));
      expect(res.code).toBe(1);
      expect(res.err).toContain("no proof: base run: the report has unrelated failures");
      expect(res.err).toContain("no-proof (unrelated-failure, base)");
      const commits = await keys(repo);
      expect(res.err).toContain(`base ${commits.base}`);
      expect(res.err).toContain(`candidate ${await repo.git(["rev-parse", "HEAD"])}`);
      expect(res.err).toContain("link the root node_modules if present");
      expect(res.err).toContain("complete file list in the check file");
      expect(res.err).toContain("unrelated failures: 1");
      expect(res.err).toContain("test/helper.test.ts >");
      expect(await worktreeCount(repo)).toBe(1);
    },
    SLOW,
  );

  test(
    "an <error> anywhere in the base report makes it no proof",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const fixture = join(repo.scratch, "report.xml");
      const secret = ["synthetic", "credential", "marker"].join("-");
      writeFileSync(
        fixture,
        `<testsuites><testsuite name="${TEST_FILE}">` +
          '<testcase name="adds two numbers"><failure type="AssertionError"/></testcase>' +
          "</testsuite>" +
          `<testsuite name="test/other.test.ts"><testcase name="${secret}">` +
          '<error message="Cannot find module ../src/gone.ts"/></testcase></testsuite></testsuites>',
      );
      const command = ["sh", "-c", `cp '${fixture}' ${REPORT}; exit 1`];
      const res = await verify(repo, repo.check(fixCheck(command)));
      expect(res.code).toBe(1);
      expect(res.err).toContain("no proof: base run: the report has unrelated failures: 1");
      expect(res.err).toContain("no-proof (unrelated-failure, base)");
      expect(res.err).toContain(secret);
      expect(JSON.stringify(rows(repo))).not.toContain(secret);
      expect(
        JSON.stringify(withStore(repo, (store) => store.eventsOfKind("verify.failed"))),
      ).not.toContain(secret);
    },
    SLOW,
  );

  test(
    "a base run of a command that does not exist is refused as no proof",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const res = await verify(repo, repo.check(fixCheck(["devd-no-such-command"])));
      expect(res.code).toBe(1);
      expect(res.err).toContain("no-proof (runner-failure, base)");
      expect(await worktreeCount(repo)).toBe(1);
    },
    SLOW,
  );

  test(
    "a declared test file that HEAD does not hold is refused before any test runs",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const check = fixCheck();
      check.fix_check.test_files = [TEST_FILE, "test/missing.test.ts"];
      const res = await verify(repo, repo.check(check));
      expect(res.code).toBe(1);
      expect(res.err).toContain("targeted-invalid");
      expect(res.err).toContain("test/missing.test.ts");
      expect(res.err).toContain("stage 1 (static); side: unknown");
      expect(res.err).toContain("counted: no; failed 0");
      expect(res.err).toContain("next: correct the issue and rerun verification");
    },
    SLOW,
  );
});

describe("devd verify: fresh reports", () => {
  test(
    "a stale base report that holds the failing ids does not count when the command writes none",
    async () => {
      const repo = await SandboxRepo.create();
      // The stale report is committed on main, so the base checkout starts with it.
      repo.config({ test_report: "reports/junit.xml" });
      await repo.git(["checkout", "-q", "main"]);
      repo.write(
        "reports/junit.xml",
        `<testsuites><testsuite name="${TEST_FILE}"><testcase name="adds two numbers"><failure type="AssertionError"/></testcase></testsuite></testsuites>`,
      );
      await repo.commitAll("a stale report");
      await repo.git(["checkout", "-q", "-B", "fix"]);
      await repo.commitFix();
      const res = await verify(repo, repo.check(fixCheck(["sh", "-c", "exit 1"])));
      expect(res.code).toBe(1);
      expect(res.err).toContain(
        "no proof: base run: the command exited with code 1 and wrote no report at reports/junit.xml",
      );
    },
    SLOW,
  );

  test(
    "a stale HEAD report that holds the passing ids does not count when the command writes none",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      repo.write(
        REPORT,
        `<testsuites><testsuite name="${TEST_FILE}"><testcase name="adds two numbers"/></testsuite></testsuites>`,
      );
      // Writes a real report in the base checkout, and none in the worktree.
      const script = `case "$PWD" in ${repo.dir}) exit 0;; esac; exec ${FIX_COMMAND.map((a) => `'${a}'`).join(" ")}`;
      const res = await verify(repo, repo.check(fixCheck(["sh", "-c", script])));
      expect(res.code).toBe(1);
      expect(res.err).toContain(
        `no proof: HEAD run: the command exited with code 0 and wrote no report at ${REPORT}`,
      );
      expect(existsSync(join(repo.dir, REPORT))).toBe(false);
    },
    SLOW,
  );

  test(
    "test_ids that no report holds get the same verdict as a check file without the field",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const plain = fixCheck();
      const ghost = `${TEST_FILE} > a test that does not exist`;
      const withIds = {
        fix_check: { ...plain.fix_check, test_ids: [ghost, "no/such.test.ts > t"] },
      };
      const stored = async (check: unknown, card: string) => {
        const res = await verify(repo, repo.check(check), card, repo.dir, {
          clock: new SupervisedClock(1_000),
        });
        const { base, tree } = await keys(repo);
        const result = resultOf(
          withStore(repo, (s) => s.getVerification(CardId.parse(card), base, tree, "static")),
        );
        return {
          code: res.code,
          err: res.err,
          out: res.out.split("\n")[0]?.replace(card, "<card>"),
          passed: result.passed,
          error_code: result.error_code,
          fix_check: result.fix_check,
          base_outcomes: result.base_outcomes,
          head_outcomes: result.head_outcomes,
        };
      };
      const without = await stored(plain, "MOX-1");
      const withGhosts = await stored(withIds, "MOX-2");
      expect(withGhosts).toEqual(without);
      expect(without).toMatchObject({
        code: 0,
        err: "",
        passed: true,
        base_outcomes: { [ID_TWO]: "assertion-failure", [ID_NEG]: "assertion-failure" },
        head_outcomes: { [ID_TWO]: "passed", [ID_NEG]: "passed" },
      });
      expect(JSON.stringify(rows(repo))).not.toContain(ghost);
    },
    SLOW,
  );

  test(
    "the gate hold does not depend on how often the clock is read",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      // The hold limit is 4 commands x 8 s x 1.5 = 48 s: 10 000 reads of a ticking clock pass it.
      repo.config({ command_timeout_ms: 8_000 });
      const counting = new CountingClock(1_000);
      const res = await verify(repo, repo.check(fixCheck()), CARD, repo.dir, { clock: counting });
      expect(counting.reads).toBeGreaterThanOrEqual(10_000);
      expect(res.err).not.toContain("gate holder exceeded");
      expect(res.out).not.toContain("gate holder exceeded");
    },
    SLOW,
  );
});

describe("devd verify: a fix check with no command", () => {
  const TEMPLATE = `${process.execPath} test --reporter=junit --reporter-outfile=${REPORT} {files}`;
  const noCommand = { fix_check: { test_files: [TEST_FILE] } };

  test(
    "the repo's verify.fix_check_cmd runs on the base and on HEAD, and the result stores the rendered command",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({
        verify: {
          targeted_cmd: `${process.execPath} test {files}`,
          test_globs: ["test/**/*.test.ts"],
          fix_check_cmd: TEMPLATE,
        },
      });
      await repo.commitFix();
      const res = await verify(repo, repo.check(noCommand));
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      const { base, tree } = await keys(repo);
      const result = resultOf(
        withStore(repo, (s) => s.getVerification(CardId.parse(CARD), base, tree, "static")),
      );
      expect<unknown>(result.fix_check).toEqual({ command: FIX_COMMAND, test_files: [TEST_FILE] });
      expect(result.base_outcomes).toEqual({
        [ID_TWO]: "assertion-failure",
        [ID_NEG]: "assertion-failure",
      });
      expect(result.head_outcomes).toEqual({ [ID_TWO]: "passed", [ID_NEG]: "passed" });
    },
    SLOW,
  );

  test(
    "with no verify.fix_check_cmd and no verify.targeted_cmd it is an input error that names the keys, and no command starts",
    async () => {
      const repo = await SandboxRepo.create();
      const ran = join(repo.scratch, "lint-ran");
      repo.config({
        lint: ["sh", "-c", `touch ${ran}`],
        test: ["sh", "-c", `touch ${ran}`],
        verify: { test_globs: ["test/**/*.test.ts"] },
      });
      await repo.commitFix();
      const res = await verify(repo, repo.check(noCommand));
      expect(res.code).toBe(2);
      expect(res.err).toContain("check-invalid");
      expect(res.err).toContain("fix_check.command");
      expect(res.err).toContain("verify.fix_check_cmd");
      expect(existsSync(ran)).toBe(false);
      expect(rows(repo)).toEqual([]);
      // The call is logged as an attempt, and it takes nothing from the failed-verify count.
      const attempts = withStore(repo, (s) => s.eventsOfKind("verify.attempt").map((e) => e.data));
      expect(attempts.map((a) => a.error_code)).toEqual(["check-invalid"]);
      expect(withStore(repo, (s) => s.verifyBudget(CardId.parse(CARD)).failures)).toBe(0);
    },
    SLOW,
  );
});

describe("devd verify: the check file", () => {
  test("a check file with neither a fix check nor no_behaviour is refused", async () => {
    const repo = await SandboxRepo.create();
    const res = await verify(repo, repo.check({}));
    expect(res.code).toBe(2);
    expect(res.err).toContain("no-check");
    expect(rows(repo)).toEqual([]);
  });

  test("a check file with both is refused", async () => {
    const repo = await SandboxRepo.create();
    const res = await verify(repo, repo.check({ ...fixCheck(), no_behaviour: "docs" }));
    expect(res.code).toBe(2);
    expect(res.err).toContain("check-invalid");
  });

  test(
    "a no_behaviour check passes on lint and test alone, and its reason is stored",
    async () => {
      const repo = await SandboxRepo.create();
      repo.write("README.md", "# sandbox\n");
      await repo.commitAll("docs: a readme");
      const reason = "docs only: adds a README";
      const res = await verify(repo, repo.check({ no_behaviour: reason }));
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      expect(res.out).toStartWith(`verify ${CARD}: passed: no behaviour change (${reason})\n`);
      const { base, tree } = await keys(repo);
      const row = withStore(repo, (s) =>
        s.getVerification(CardId.parse(CARD), base, tree, "static"),
      );
      expect(resultOf(row)).toMatchObject({
        passed: true,
        class: "no_behaviour",
        reason,
        fix_check: null,
        base_outcomes: null,
        head_outcomes: null,
      });
    },
    SLOW,
  );

  test("a reason that is not one line is refused", async () => {
    const repo = await SandboxRepo.create();
    const res = await verify(repo, repo.check({ no_behaviour: "line one\nline two" }));
    expect(res.code).toBe(2);
    expect(res.err).toContain("check-invalid");
  });
});

describe("devd verify: the result belongs to HEAD's tree", () => {
  test(
    "a fix only in the working tree, unstaged or staged, is refused and leaves no result for any tree",
    async () => {
      const repo = await SandboxRepo.create();
      // The new tests are committed; the fix itself is not.
      await repo.commitTests();
      repo.writeFix();
      const check = repo.check(fixCheck());

      const unstaged = await verify(repo, check);
      expect(unstaged.code).toBe(1);
      expect(unstaged.err).toContain("dirty-tree");
      await repo.git(["add", "src/math.ts"]);
      const staged = await verify(repo, check);
      expect(staged.code).toBe(1);
      expect(staged.err).toContain("dirty-tree");

      // The tree id the working tree would have if it were committed.
      const index = join(repo.scratch, "index");
      await repo.git(["read-tree", "HEAD"], { GIT_INDEX_FILE: index });
      await repo.git(["add", "-A"], { GIT_INDEX_FILE: index });
      const workTree = await repo.git(["write-tree"], { GIT_INDEX_FILE: index });
      const { base, tree } = await keys(repo);
      expect(workTree).not.toBe(tree);
      const card = CardId.parse(CARD);
      expect(withStore(repo, (s) => s.getVerification(card, base, workTree, "static"))).toBeNull();
      expect(withStore(repo, (s) => s.getVerification(card, base, tree, "static"))).toBeNull();
      expect(rows(repo)).toEqual([]);
    },
    SLOW,
  );

  test(
    "a command that changes a tracked file makes the result stale, and it is refused",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({ lint: ["sh", "-c", "echo changed >> src/math.ts"] });
      repo.write("README.md", "# sandbox\n");
      await repo.commitAll("docs");
      const res = await verify(repo, repo.check({ no_behaviour: "docs" }));
      expect(res.code).toBe(1);
      expect(res.err).toContain("tree-changed");
      expect(rows(repo)).toEqual([]);
    },
    SLOW,
  );
});

describe("devd verify: lint and test", () => {
  test(
    "a change that breaks a test fails, and the failure is stored and logged",
    async () => {
      const repo = await SandboxRepo.create();
      repo.write(
        "src/math.ts",
        "export function add(a: number, b: number): number {\n  return a * b;\n}\n",
      );
      await repo.commitAll("break add");
      const res = await verify(repo, repo.check({ no_behaviour: "a refactor" }));
      expect(res.code).toBe(1);
      expect(res.err).toContain("tests-failed");
      expect(res.err).toContain("adds zero");
      const [row] = rows(repo);
      expect(row?.passed).toBe(false);
      expect(resultOf(row).error_code).toBe("tests-failed");
      expect(verifyLog(repo)).toMatchObject([
        { outcome: "passed" },
        { outcome: "failed", error_code: "tests-failed" },
      ]);
    },
    SLOW,
  );

  test(
    "a lint failure fails before the tests run",
    async () => {
      const repo = await SandboxRepo.create();
      const marker = join(repo.scratch, "tested");
      repo.config({ lint: ["sh", "-c", "exit 3"], test: ["sh", "-c", `: > '${marker}'`] });
      const res = await verify(repo, repo.check({ no_behaviour: "a refactor" }));
      expect(res.code).toBe(1);
      expect(res.err).toContain("lint-failed");
      expect(res.err).not.toContain("host-loaded");
      expect(existsSync(marker)).toBe(false);
    },
    SLOW,
  );

  test(
    "a test command that exits 3 is host-loaded: exit 3, stored as not passed, logged inconclusive, counted",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({ test: ["sh", "-c", "echo busy; exit 3"] });
      const res = await verify(repo, repo.check({ no_behaviour: "a refactor" }));
      expect(res.code).toBe(3);
      expect(res.err).toContain(
        "host-loaded: the host was too loaded to run the tests; rerun when it is quieter",
      );
      expect(res.err).toContain("busy");
      const [row] = rows(repo);
      expect(row?.passed).toBe(false);
      expect(resultOf(row).error_code).toBe("host-loaded");
      await verify(repo, repo.check({ no_behaviour: "a refactor" }));
      expect(verifyLog(repo)).toMatchObject([
        { attempt: 1, outcome: "passed" },
        { attempt: 2, outcome: "inconclusive", error_code: "host-loaded" },
        { attempt: 3, outcome: "passed" },
        { attempt: 4, outcome: "inconclusive", error_code: "host-loaded" },
      ]);
    },
    SLOW,
  );

  test(
    "a test command that exits 1 is still tests-failed with exit 1",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({ test: ["sh", "-c", "exit 1"] });
      const res = await verify(repo, repo.check({ no_behaviour: "a refactor" }));
      expect(res.code).toBe(1);
      expect(res.err).toContain("tests-failed");
      expect(verifyLog(repo)).toMatchObject([
        { outcome: "passed" },
        { outcome: "failed", error_code: "tests-failed" },
      ]);
    },
    SLOW,
  );

  test(
    "a failing test run prints the gate's failure list and the failing test",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({
        test: [
          "sh",
          "-c",
          "echo 'test-run FAILED:'; echo '  t.test.ts left 1 process(es)'; echo '(fail) a > b' >&2; exit 1",
        ],
      });
      const res = await verify(repo, repo.check({ no_behaviour: "a refactor" }));
      expect(res.code).toBe(1);
      const at = res.err.indexOf("tests-failed:");
      expect(res.err.slice(at)).toContain(
        "\ntest-run FAILED:\n  t.test.ts left 1 process(es)\n(fail) a > b\n(fail) a > b",
      );
    },
    SLOW_FIXTURE,
  );

  test(
    "an input error exits 2",
    async () => {
      const repo = await SandboxRepo.create();
      const res = await verify(repo, repo.check({}));
      expect(res.code).toBe(2);
    },
    SLOW,
  );

  test("a missing repo config is refused", async () => {
    const repo = await SandboxRepo.create();
    repo.write(".devd/config.json", "{}");
    const res = await verify(repo, repo.check({ no_behaviour: "docs" }));
    expect(res.code).toBe(2);
    expect(res.err).toContain("repo-config");
    expect(res.err).toContain(".devd/config.json");
  });
});

describe("devd verify: the repo config of a card worktree", () => {
  /** A card worktree on its own branch with one commit. */
  async function cardWorktree(repo: SandboxRepo, name: string) {
    const wt = join(repo.dir, ".devd", "worktrees", name);
    await repo.git(["worktree", "add", "-q", wt, "-b", `devd/${name}`]);
    writeFileSync(join(wt, "notes.md"), "a note\n");
    await repo.git(["-C", wt, "add", "-A"]);
    await repo.git(["-C", wt, "commit", "-q", "-m", "Add a note"]);
    return wt;
  }

  /** A lint command that records who ran it. */
  const lintMarker = (repo: SandboxRepo, who: string) => [
    "sh",
    "-c",
    `echo ${who} >> '${join(repo.scratch, "lint.marker")}'`,
  ];
  const marker = (repo: SandboxRepo) => readFileSync(join(repo.scratch, "lint.marker"), "utf8");

  test(
    "a worktree with no config runs the primary checkout's commands",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({ lint: lintMarker(repo, "primary") });
      const wt = await cardWorktree(repo, "MOX-1");
      expect(existsSync(join(wt, ".devd", "config.json"))).toBe(false);
      const res = await verify(repo, repo.check({ no_behaviour: "a note" }), CARD, wt);
      expect(res).toMatchObject({ code: 0, err: "" });
      expect(marker(repo)).toBe("primary\n");
    },
    SLOW,
  );

  test(
    "a config in the worktree has no effect",
    async () => {
      const repo = await SandboxRepo.create();
      repo.config({ lint: lintMarker(repo, "primary") });
      const wt = await cardWorktree(repo, "MOX-1");
      mkdirSync(join(wt, ".devd"), { recursive: true });
      writeFileSync(
        join(wt, ".devd", "config.json"),
        JSON.stringify({
          lint: lintMarker(repo, "worktree"),
          test: ["sh", "-c", "exit 0"],
          test_report: REPORT,
        }),
      );
      const res = await verify(repo, repo.check({ no_behaviour: "a note" }), CARD, wt);
      expect(res).toMatchObject({ code: 0, err: "" });
      expect(marker(repo)).toBe("primary\n");
    },
    SLOW,
  );
});

describe("devd verify: the test command of the primary checkout", () => {
  test(
    "the full run executes the primary test command, not the one of a worktree copy",
    async () => {
      const repo = await SandboxRepo.create();
      const markerPath = join(repo.scratch, "test.marker");
      const testCmd = (who: string) => ["sh", "-c", `echo ${who} >> '${markerPath}'`];
      repo.config({ test: testCmd("primary") });
      const wt = join(repo.dir, ".devd", "worktrees", "MOX-1");
      await repo.git(["worktree", "add", "-q", wt, "-b", "devd/MOX-1"]);
      writeFileSync(join(wt, "notes.md"), "a note\n");
      await repo.git(["-C", wt, "add", "-A"]);
      await repo.git(["-C", wt, "commit", "-q", "-m", "Add a note"]);
      mkdirSync(join(wt, ".devd"), { recursive: true });
      writeFileSync(
        join(wt, ".devd", "config.json"),
        JSON.stringify({
          lint: ["sh", "-c", "exit 0"],
          test: testCmd("copy"),
          test_report: REPORT,
        }),
      );
      await verify(repo, repo.check({ no_behaviour: "a note" }), CARD, wt);
      await verify(repo, repo.check({ no_behaviour: "a note" }), CARD, wt, { full: true });
      const ran = existsSync(markerPath) ? readFileSync(markerPath, "utf8") : "";
      expect(ran).toContain("primary");
      expect(ran).not.toContain("copy");
    },
    SLOW,
  );
});

describe("devd verify: no primary config", () => {
  test(
    "a worktree copy is not run when the primary checkout has no config",
    async () => {
      const repo = await SandboxRepo.create();
      const wt = join(repo.dir, ".devd", "worktrees", "MOX-1");
      await repo.git(["worktree", "add", "-q", wt, "-b", "devd/MOX-1"]);
      const markerPath = join(repo.scratch, "lint.marker");
      mkdirSync(join(wt, ".devd"), { recursive: true });
      writeFileSync(
        join(wt, ".devd", "config.json"),
        JSON.stringify({
          lint: ["sh", "-c", `echo copy >> '${markerPath}'`],
          test: ["sh", "-c", "exit 0"],
          test_report: REPORT,
        }),
      );
      rmSync(join(repo.dir, ".devd", "config.json"));
      const res = await verify(repo, repo.check({ no_behaviour: "a note" }), CARD, wt);
      expect(res.code).toBe(2);
      expect(res.err).toContain("repo-config");
      expect(existsSync(markerPath)).toBe(false);
    },
    SLOW,
  );
});

describe("devd verify: log", () => {
  test(
    "each call and its outcome are logged with card, attempt, duration and error code",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      await verify(repo, repo.check({}));
      await verify(repo, repo.check(fixCheck(ALL_PASS)));
      await verify(repo, repo.check(fixCheck()));
      await verify(repo, repo.check({}), "MOX-2");
      const log = verifyLog(repo);
      expect(log.map(({ duration_ms: _d, ...rest }) => rest)).toEqual([
        { kind: "verify", card: CARD, attempt: 1, outcome: "failed", error_code: "no-check" },
        { kind: "verify", card: CARD, attempt: 2, outcome: "failed", error_code: "passes-on-base" },
        { kind: "verify", card: CARD, attempt: 3, outcome: "passed", error_code: null },
        { kind: "verify", card: CARD, attempt: 4, outcome: "passed", error_code: null },
        { kind: "verify", card: "MOX-2", attempt: 1, outcome: "failed", error_code: "no-check" },
      ]);
      for (const line of log) expect(line.duration_ms).toBeGreaterThan(0);
      // A result records the attempt that made it.
      const { base, tree } = await keys(repo);
      const row = withStore(repo, (s) =>
        s.getVerification(CardId.parse(CARD), base, tree, "static"),
      );
      expect(resultOf(row).attempt).toBe(3);
    },
    SLOW,
  );
});

describe("devd verify: a host that was too loaded", () => {
  test(
    "devd ship refuses the tree with no-full-pass",
    async () => {
      const repo = await ShipRepo.create();
      repo.config({ test: ["sh", "-c", "exit 3"] });
      await repo.commit({ "src/greet.ts": "export const greet = () => 'hi';\n" }, "Add greeting");
      mkdirSync(join(repo.home, ".devd"), { recursive: true });
      writeFileSync(
        join(repo.home, ".devd", "config.json"),
        JSON.stringify({
          connections: {
            one: {
              kind: "linear",
              workspace: "personal",
              team: "A",
              api_key_env: "DEVD_TEST_KEY_ONE",
              states: {
                ready: "Todo",
                in_progress: "In Progress",
                in_review: "In Review",
                done: "Done",
              },
            },
          },
          projects: { p1: { repo: repo.dir, connection: "one" } },
        }),
      );
      const tracker = new FakeTracker([
        { id: "s-todo", name: "Todo" },
        { id: "s-progress", name: "In Progress" },
        { id: "s-review", name: "In Review" },
        { id: "s-done", name: "Done" },
      ]);
      tracker.put("A-1", "In Progress", "Greet", "Greets the user.");
      const clock = new SupervisedClock(10_000);
      const host = new FakeCodeHost(repo.remote, clock);
      const run = async (argv: readonly string[]) => {
        let out = "";
        const deps: CliDeps = {
          clock,
          env: { ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one" },
          cwd: repo.dir,
          out: (t) => {
            out += t;
          },
          err: () => {},
          which: () => null,
          tracker: fakeFactory({ one: tracker }).factory,
          reviewer: () => {
            throw new Error("this test never reaches a reviewer");
          },
          verifyResults: storedVerifyResults,
          runner: () => {
            throw new Error("these tests never start a session");
          },
          git: gitRunner,
          codeHost: host.factory(),
          readStdin: async () => "",
        };
        const code = await (argv[0] === "verify" ? bothStages(argv, deps) : main(argv, deps));
        return { code, out: out.trim() };
      };
      repo.write("check.json", JSON.stringify({ no_behaviour: "a refactor" }));
      const verified = await run([
        "verify",
        "--card",
        "A-1",
        "--check",
        join(repo.dir, "check.json"),
      ]);
      expect(verified.code).toBe(3);
      const shipped = await run(["ship", "A-1", "--project", "p1"]);
      expect(shipped.code).toBe(1);
      expect(shipped.out).toStartWith("refused no-full-pass");
    },
    SLOW,
  );
});

describe("devd verify: leftover base checkouts", () => {
  const DEAD_PID = 2_147_483_646;

  async function commonDir(repo: SandboxRepo): Promise<string> {
    return join(
      await repo.git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      "devd-verify",
    );
  }

  /** A scratch directory with a real worktree entry; `pid` null writes no owner file. */
  async function leftover(repo: SandboxRepo, name: string, pid: number | null): Promise<string> {
    const dir = join(await commonDir(repo), name);
    mkdirSync(dir, { recursive: true });
    await repo.git(["worktree", "add", "--detach", join(dir, "checkout"), "HEAD"]);
    if (pid !== null) writeFileSync(join(dir, "owner.pid"), `${pid}\n`);
    return dir;
  }

  const entries = async (repo: SandboxRepo) => repo.git(["worktree", "list", "--porcelain"]);

  test(
    "a dead owner and a missing owner file are removed; a live owner is kept, however old",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const dead = await leftover(repo, "dead", DEAD_PID);
      const none = await leftover(repo, "none", null);
      const alive = await leftover(repo, "alive", process.pid);
      const old = new Date(0);
      utimesSync(alive, old, old);

      const res = await verify(repo, repo.check(fixCheck()));
      expect(res.code).toBe(0);
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(none)).toBe(false);
      expect(existsSync(alive)).toBe(true);
      const list = await entries(repo);
      expect(list).not.toContain(dead);
      expect(list).not.toContain(none);
      expect(list).toContain(join(alive, "checkout"));
    },
    SLOW,
  );

  test(
    "a stale directory whose worktree removal fails is still deleted, and the run carries on",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const stale = join(await commonDir(repo), "broken");
      mkdirSync(join(stale, "checkout"), { recursive: true });
      writeFileSync(join(stale, "owner.pid"), `${DEAD_PID}\n`);

      const res = await verify(repo, repo.check(fixCheck()));
      expect(res.code).toBe(0);
      expect(existsSync(stale)).toBe(false);
    },
    SLOW,
  );

  test(
    "only the repository that runs is cleaned",
    async () => {
      const a = await SandboxRepo.create();
      const b = await SandboxRepo.create();
      await a.commitFix();
      const staleA = await leftover(a, "stale", DEAD_PID);
      const staleB = await leftover(b, "stale", DEAD_PID);

      const res = await verify(a, a.check(fixCheck()));
      expect(res.code).toBe(0);
      expect(existsSync(staleA)).toBe(false);
      expect(existsSync(staleB)).toBe(true);
      expect(await entries(b)).toContain(join(staleB, "checkout"));
    },
    SLOW,
  );

  test(
    "the base run's scratch directory is under the devd temp folder and names the current pid",
    async () => {
      const repo = await SandboxRepo.create();
      await repo.commitFix();
      const probe = join(repo.scratch, "probe");
      const command = [
        "sh",
        "-c",
        `[ -e ${probe}.pid ] || { cp ../owner.pid ${probe}.pid && pwd -P > ${probe}.cwd; }; exec "$0" "$@"`,
        ...FIX_COMMAND,
      ];
      const res = await verify(repo, repo.check(fixCheck(command)));
      expect(res.code).toBe(0);
      expect(existsSync(`${probe}.pid`)).toBe(true);
      expect(readFileSync(`${probe}.pid`, "utf8").trim()).toBe(String(process.pid));
      const cwd = readFileSync(`${probe}.cwd`, "utf8").trim();
      const tmpRoot = join(repo.home, ".devd/tmp/verify-base", `pid-${process.pid}`);
      expect(cwd.startsWith(realpathSync(tmpRoot))).toBe(true);
      expect(readdirSync(tmpRoot)).toEqual([]);
    },
    SLOW,
  );
});

describe("devd verify: the base checkout links the root's node_modules", () => {
  const PKG = "node_modules/tinypkg/index.ts";

  /**
   * With a marker path, the command first records the directory it runs in, then whether
   * node_modules exists there as any entry, a dangling symlink included. It then makes a
   * node_modules directory of its own, which cleanup must not trip over.
   */
  function check(marker?: string) {
    const command = [...FIX_COMMAND.slice(0, -1), "test/val.test.ts"];
    return {
      fix_check: {
        command:
          marker === undefined
            ? command
            : [
                "sh",
                "-c",
                `pwd > "${marker}"; if [ -e node_modules ] || [ -L node_modules ]; then echo linked; else echo none; fi >> "${marker}"; mkdir -p node_modules; exec "$@"`,
                "sh",
                ...command,
              ],
        test_files: ["test/val.test.ts"],
      },
    };
  }

  async function setup(withModules: boolean, importName: string, headImport = importName) {
    const repo = await SandboxRepo.create();
    // The repo test step runs only the old test: the fix check's file may not load here.
    // The targeted step is a no-op, so the fix check's own base and HEAD runs are what these tests reach.
    repo.config({
      test: [process.execPath, "test", TEST_FILE],
      verify: { targeted_cmd: "true {files}", test_globs: ["test/**/*.test.ts"] },
    });
    repo.write(".git/info/exclude", "/.devd/\n/node_modules/\n");
    // Base, on main: val() is wrong (returns 0) and imports the package.
    await repo.git(["checkout", "-q", "main"]);
    repo.write(
      "src/val.ts",
      `import { value } from "${importName}";\nexport const val = (): number => value * 0;\n`,
    );
    await repo.commitAll("add val");
    await repo.git(["checkout", "-q", "-B", "fix"]);
    repo.write(
      "src/val.ts",
      `import { value } from "${headImport}";\nexport const val = (): number => value + 1;\n`,
    );
    repo.write(
      "test/val.test.ts",
      'import { expect, test } from "bun:test";\nimport { val } from "../src/val.ts";\n\ntest("val", () => {\n  expect(val()).toBe(42);\n});\n',
    );
    await repo.commitAll("fix val");
    // A card worktree, as in production: its git common dir is outside it, so the base
    // checkout cannot find packages by walking up to the worktree.
    const wt = join(repo.scratch, "card-wt");
    await repo.git(["worktree", "add", "-q", "-b", "card", wt, "fix"]);
    if (withModules) {
      mkdirSync(join(wt, "node_modules/tinypkg"), { recursive: true });
      writeFileSync(join(wt, PKG), "export const value = 41;\n");
      writeFileSync(
        join(wt, "node_modules/tinypkg/package.json"),
        '{"name":"tinypkg","main":"index.ts"}\n',
      );
    }
    return { repo, wt };
  }

  test(
    "a test that imports a package fails by assertion on the base and passes on HEAD",
    async () => {
      const { repo, wt } = await setup(true, "tinypkg");
      const res = await verify(repo, repo.check(check()), CARD, wt);
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      expect(existsSync(join(wt, PKG))).toBe(true);
      expect(existsSync(join(wt, "node_modules/tinypkg/package.json"))).toBe(true);
      expect(await worktreeCount(repo)).toBe(2);
      // The base checkouts live under the git common dir: none is left there.
      const scratchDir = join(
        await repo.git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        "devd-verify",
      );
      expect(existsSync(scratchDir) ? readdirSync(scratchDir) : []).toEqual([]);
    },
    SLOW_FIXTURE,
  );

  test(
    "a root without node_modules links nothing and the base run still starts",
    async () => {
      const { repo, wt } = await setup(false, "tinypkg");
      const marker = join(repo.scratch, "base-cwd");
      const res = await verify(repo, repo.check(check(marker)), CARD, wt);
      expect(res.code).toBe(1);
      expect(res.err).not.toContain("ENOENT");
      // The command ran inside the temporary base checkout...
      const seen = readFileSync(marker, "utf8");
      expect(seen).toContain("/.devd/tmp/verify-base/");
      // ...with no node_modules entry at all, not even a dangling link.
      expect(seen.trim().split("\n").at(-1)).toBe("none");
      // ...and the stored result is the base-side no-proof with the import error.
      const { base, tree } = await keys(repo);
      const stored = resultOf(
        withStore(repo, (s) => s.getVerification(CardId.parse(CARD), base, tree, "static")),
      );
      expect(stored.passed).toBe(false);
      expect(stored.error_code).toBe("no-proof");
      expect(stored.detail).toContain("base run");
      expect(stored.detail).not.toContain("Cannot find package 'tinypkg'");
      expect(stored.detail).toContain(
        "rerun the fix-check command locally on the indicated checkout to inspect details",
      );
      expect(await worktreeCount(repo)).toBe(2);
      expect(existsSync(join(wt, "node_modules"))).toBe(false);
    },
    SLOW_FIXTURE,
  );

  test(
    "a package missing from node_modules too is still no proof, with the import error",
    async () => {
      const { repo, wt } = await setup(true, "absentpkg");
      const res = await verify(repo, repo.check(check()), CARD, wt);
      expect(res.code).toBe(1);
      expect(res.err).toContain("no-proof");
      expect(res.err).not.toContain("Cannot find package 'absentpkg'");
      expect(res.err).toContain(
        "rerun the fix-check command locally on the indicated checkout to inspect details",
      );
      expect(existsSync(join(wt, PKG))).toBe(true);
    },
    SLOW_FIXTURE,
  );
});

describe("devd verify: default targeted keys", () => {
  const PKG_JSON = JSON.stringify({ scripts: { test: "bun test" } });

  async function bunRepo() {
    const repo = await SandboxRepo.create();
    // The repo config sets no targeted key: the Bun repo default must apply.
    repo.config({ verify: undefined });
    repo.write("package.json", PKG_JSON);
    return repo;
  }

  test(
    "a failing selected file fails verify and is named",
    async () => {
      const repo = await bunRepo();
      await repo.commitFix();
      repo.write(
        "test/broken.test.ts",
        'import { expect, test } from "bun:test";\n\ntest("broken", () => {\n  expect(1).toBe(2);\n});\n',
      );
      await repo.commitAll("add a broken test");
      const check = fixCheck();
      const res = await verify(
        repo,
        repo.check({ ...check, targeted_tests: [TEST_FILE, "test/broken.test.ts"] }),
      );
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("targeted-failed");
      expect(res.err).toContain("test/broken.test.ts");
    },
    SLOW_FIXTURE,
  );

  test(
    "selected files that all pass let verify succeed",
    async () => {
      const repo = await bunRepo();
      await repo.commitFix();
      const res = await verify(repo, repo.check(fixCheck()));
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
    },
    SLOW_FIXTURE,
  );
});

// The gate enforces a 55 s file limit, including this 30 s test and cleanup.
const OWNERSHIP_GIT_TIMEOUT_MS = 2_000;
describe("verify configuration ownership", () => {
  test("selects each clone and its worktree, without copying configuration", async () => {
    const repo = await SandboxRepo.create(2_000);
    await repo.commitFix();
    const a = join(repo.scratch, "a");
    const b = join(repo.scratch, "b");
    const wt = join(repo.scratch, "worktree");
    const git = async (cwd: string, ...args: string[]) => {
      const result = await exec({
        cmd: "git",
        args,
        cwd,
        env: repo.env(),
        timeoutMs: OWNERSHIP_GIT_TIMEOUT_MS,
        purpose: "test: clone configuration",
      });
      if (result.exitCode !== 0) throw new Error(result.stderr);
      return result.stdout.trim();
    };
    for (const dir of [a, b]) {
      await git(repo.scratch, "clone", "-q", repo.dir, dir);
      await git(dir, "branch", "main", "origin/main");
    }
    await git(b, "worktree", "add", "-q", "--detach", wt, "HEAD");
    const marker = join(repo.scratch, "commands");
    const targetedMarker = join(repo.scratch, "targeted-ran");
    const fixMarker = join(repo.scratch, "fix-ran");
    const targetedScript = join(repo.scratch, "targeted.cjs");
    writeFileSync(
      targetedScript,
      `require("node:fs").appendFileSync(${JSON.stringify(targetedMarker)}, "ran\\n"); process.exit(require("node:child_process").spawnSync(process.execPath, ["test", ...process.argv.slice(2)], {stdio:"inherit"}).status ?? 1);`,
    );
    const config = (dir: string, label: string, timeout: number) => {
      const path = join(dir, ".devd", "config.json");
      mkdirSync(join(dir, ".devd"), { recursive: true });
      const script = `printf '%s:%s\\n' '${label}' "$PWD" >> '${marker}'`;
      const body = JSON.stringify({
        lint: ["sh", "-c", script],
        test: ["sh", "-c", "true"],
        test_report: ".devd/junit.xml",
        command_timeout_ms: timeout,
        verify: {
          targeted_cmd: `${process.execPath} ${targetedScript} {files}`,
          test_globs: ["test/**/*.test.ts"],
        },
      });
      writeFileSync(path, body);
      return body;
    };
    const aBytes = config(a, "A", 4000);
    const bBytes = config(b, "B", 5000);
    const selected = async (dir: string) =>
      repoConfigPath(
        dir,
        await git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      );
    for (const { dir, owner, timeout } of [
      { dir: a, owner: a, timeout: 4000 },
      { dir: b, owner: b, timeout: 5000 },
      { dir: wt, owner: b, timeout: 5000 },
    ]) {
      expect(await selected(dir)).toBe(join(owner, ".devd", "config.json"));
      const loaded = loadRepoConfig(await selected(dir));
      expect(loaded.ok && loaded.value.command_timeout_ms).toBe(timeout);
    }
    const baseMarker = join(repo.scratch, "base-config");
    const script = `const fs = require("node:fs"); const cp = require("node:child_process"); fs.appendFileSync(${JSON.stringify(fixMarker)}, "ran\\n"); fs.appendFileSync(${JSON.stringify(baseMarker)}, JSON.stringify({cwd:process.cwd(), config:fs.existsSync(".devd/config.json")}) + "\\n"); process.exit(cp.spawnSync(process.execPath, ["test", "--reporter=junit", "--reporter-outfile=.devd/junit.xml", ${JSON.stringify(TEST_FILE)}], {stdio:"inherit"}).status ?? 1);`;
    const check = repo.check({
      fix_check: {
        command: [process.execPath, "-e", script],
        test_files: [TEST_FILE],
      },
    });
    const never = () => {
      throw new Error("unexpected external access");
    };
    async function verify(cwd: string, card: string) {
      let error = "";
      const deps: CliDeps = {
        clock: new SupervisedClock(1000),
        gitTimeoutMs: OWNERSHIP_GIT_TIMEOUT_MS,
        env: repo.env(),
        cwd,
        out: () => {},
        err: (s) => {
          error += withoutLiveOutputLine(s);
        },
        which: () => null,
        tracker: never,
        reviewer: never,
        runner: never,
        codeHost: never,
        providers: never,
        verifyResults: storedVerifyResults,
        git: gitRunner,
        readStdin: async () => "",
      };
      return { code: await main(["verify", "--card", card, "--check", check], deps), error };
    }
    for (const { dir, card } of [
      { dir: a, card: "A-1" },
      { dir: b, card: "B-1" },
      { dir: wt, card: "B-2" },
    ]) {
      const result = await verify(dir, card);
      expect(result.error).toBe("");
      expect(result.code).toBe(0);
    }
    const lines = readFileSync(marker, "utf8");
    expect(lines).toContain(`A:${a}`);
    expect(lines).toContain(`B:${b}`);
    expect(lines).toContain(`B:${wt}`);
    expect(existsSync(join(wt, ".devd", "config.json"))).toBe(false);
    const checkouts = readFileSync(baseMarker, "utf8")
      .trim()
      .split("\n")
      .map((line) => z.object({ cwd: z.string(), config: z.boolean() }).parse(JSON.parse(line)));
    expect(checkouts.filter((entry) => ![a, b, wt].includes(entry.cwd)).length).toBe(3);
    for (const entry of checkouts) expect(entry.config).toBe(entry.cwd === a || entry.cwd === b);
    expect(readFileSync(join(b, ".devd", "config.json"), "utf8")).toBe(bBytes);
    config(wt, "W", 6000);
    // A copy in the worktree has no effect: the primary checkout's file is still the one read.
    expect(await selected(wt)).toBe(join(b, ".devd", "config.json"));
    const local = loadRepoConfig(await selected(wt));
    expect(local.ok && local.value.command_timeout_ms).toBe(5000);
    expect((await verify(wt, "B-5")).code).toBe(0);
    expect(readFileSync(marker, "utf8")).not.toContain(`W:${wt}`);
    const evidenceBeforeFailure = [marker, targetedMarker, fixMarker, baseMarker].map((p) =>
      readFileSync(p, "utf8"),
    );
    const unchangedAfterFailure = () => {
      expect(
        [marker, targetedMarker, fixMarker, baseMarker].map((p) => readFileSync(p, "utf8")),
      ).toEqual(evidenceBeforeFailure);
      expect(readFileSync(join(a, ".devd", "config.json"), "utf8")).toBe(aBytes);
    };
    // The file read for the worktree is the primary checkout's: a broken one is put back.
    const restoreB = () => writeFileSync(join(b, ".devd", "config.json"), bBytes);
    writeFileSync(await selected(wt), "{}");
    const invalid = await verify(wt, "B-6");
    expect(invalid.code).toBe(2);
    expect(invalid.error).toContain("lint");
    expect(readFileSync(await selected(wt), "utf8")).toBe("{}");
    unchangedAfterFailure();
    restoreB();
    writeFileSync(await selected(wt), "{");
    expect(loadRepoConfig(await selected(wt)).ok).toBe(false);
    expect((await verify(wt, "B-3")).error).toContain("not valid JSON");
    expect(readFileSync(await selected(wt), "utf8")).toBe("{");
    unchangedAfterFailure();
    restoreB();
    rmSync(join(wt, ".devd", "config.json"));
    rmSync(join(b, ".devd", "config.json"));
    const missing = await verify(wt, "B-4");
    expect(missing.code).toBe(2);
    expect(missing.error).toContain(`owning clone: ${b}`);
    expect(missing.error).toContain(join(b, ".devd", "config.json"));
    expect(missing.error).not.toContain(join(wt, ".devd", "config.json"));
    expect(
      [marker, targetedMarker, fixMarker, baseMarker].map((p) => readFileSync(p, "utf8")),
    ).toEqual(evidenceBeforeFailure);
    expect(existsSync(join(wt, ".devd", "config.json"))).toBe(false);
    expect(readFileSync(join(a, ".devd", "config.json"), "utf8")).toBe(aBytes);
    expect(bBytes).toContain('"command_timeout_ms":5000');
    rmSync(join(a, ".devd", "config.json"));
    const directMissing = await verify(a, "A-7");
    expect(directMissing.code).toBe(2);
    expect(directMissing.error).toContain(`owning clone: ${a}`);
    expect(directMissing.error).toContain(`attempted: ${join(a, ".devd", "config.json")}`);
    expect(directMissing.error.match(/\.devd\/config\.json/g)?.length).toBe(2);
    const custom = join(repo.scratch, "custom");
    await git(
      repo.scratch,
      "clone",
      "-q",
      "--separate-git-dir",
      join(repo.scratch, "git-dir"),
      repo.dir,
      custom,
    );
    const customMissing = await verify(custom, "C-1");
    expect(customMissing.code).toBe(2);
    expect(customMissing.error).toContain("owning clone: unavailable");
    expect(customMissing.error).toContain(`attempted: ${join(custom, ".devd", "config.json")}`);
    expect(customMissing.error.match(/\.devd\/config\.json/g)?.length).toBe(2);
  }, 30000);
});

test(
  "diagnostics guide a corrected real check without exposing report or command output",
  async () => {
    const repo = await SandboxRepo.create();
    await repo.commitFix();
    const invalidCommand = [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(REPORT)}, "not XML private-report-body"); process.stderr.write("private-command-output"); process.exit(1)`,
    ];
    const invalid = await verify(repo, repo.check(fixCheck(invalidCommand)));
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain("no-proof (invalid-report, base)");
    expect(invalid.err).toContain("stage 1 (static); side: base");
    expect(invalid.err).toContain("counted: yes; failed 1");
    expect(invalid.err).toContain("next: correct the issue and rerun verification");
    const commits = await keys(repo);
    expect(invalid.err).toContain(`base ${commits.base}`);
    expect(invalid.err).toContain(`candidate ${await repo.git(["rev-parse", "HEAD"])}`);
    expect(invalid.err).toContain("copy the declared test files");
    expect(invalid.err).toContain(TEST_FILE);
    expect(invalid.err).not.toContain("private-report-body");
    expect(invalid.err).not.toContain("private-command-output");
    const failedEvents = JSON.stringify(
      withStore(repo, (store) => store.eventsOfKind("verify.failed")),
    );
    expect(failedEvents).not.toContain("private-report-body");
    expect(failedEvents).not.toContain("private-command-output");
    const corrected = await verify(repo, repo.check(fixCheck()));
    expect(corrected.code).toBe(0);
    const { base, tree } = await keys(repo);
    expect(
      resultOf(
        withStore(repo, (store) => store.getVerification(CardId.parse(CARD), base, tree, "static")),
      ),
    ).toMatchObject({
      passed: true,
      base_outcomes: { [ID_TWO]: "assertion-failure" },
      head_outcomes: { [ID_TWO]: "passed" },
    });
    expect(withStore(repo, (store) => store.verifyBudget(CardId.parse(CARD)).failures)).toBe(1);
  },
  SLOW,
);

test(
  "report names stay out of CLI diagnostics and persisted failure records",
  async () => {
    const repo = await SandboxRepo.create();
    await repo.commitFix();
    const secret = ["synthetic", "credential", "marker"].join("-");
    const command = [
      process.execPath,
      "-e",
      `const n = ["synthetic", "credential", "marker"].join("-"); require("node:fs").writeFileSync(${JSON.stringify(REPORT)}, \`<testsuite name="suite"><testcase name="\${n}"><error message="boom"/></testcase></testsuite>\`);`,
    ];
    const result = await verify(repo, repo.check(fixCheck(command)));
    expect(result.code).toBe(1);
    expect(result.err).toContain("no-proof (unrelated-failure, base)");
    expect(result.err).toContain("unrelated failures: 1");
    expect(result.err).toContain(secret);
    expect(result.out).not.toContain(secret);
    expect(JSON.stringify(rows(repo))).not.toContain(secret);
    expect(
      JSON.stringify(withStore(repo, (store) => store.eventsOfKind("verify.failed"))),
    ).not.toContain(secret);
    const entry = join(import.meta.dir, "../../../src/cli/main.ts");
    const cli = await exec({
      cmd: process.execPath,
      args: [entry, "verify", "--card", "MOX-2", "--check", repo.check(fixCheck(command))],
      cwd: repo.dir,
      env: repo.env(),
      // hygiene-allow real-deadline: this bounds a hung CLI child; its result is checked after normal exit.
      timeoutMs: 30_000,
      purpose: "test: real verify entry point",
    });
    expect(cli.exitCode).toBe(1);
    expect(cli.stderr).toContain("unrelated failures: 1");
    expect(cli.stderr).toContain(secret);
    expect(cli.stdout).not.toContain(secret);
    expect(JSON.stringify(rows(repo))).not.toContain(secret);
  },
  SLOW,
);

test(
  "a real fix-check timeout reports its side, count, and next action",
  async () => {
    const repo = await SandboxRepo.create();
    await repo.commitFix();
    repo.config({ command_timeout_ms: 1000 });
    const result = await verify(
      repo,
      repo.check(fixCheck([process.execPath, "-e", "setTimeout(() => {}, 30000)"])),
    );
    expect(result.code).toBe(1);
    expect(result.err).toContain("no-proof (timeout, base)");
    expect(result.err).toContain("stage 1 (static); side: base");
    expect(result.err).toContain("counted: yes; failed 1");
    expect(result.err).toContain("next: correct the issue and rerun verification");
  },
  SLOW,
);

test(
  "a nonzero candidate command is disclosed while the proving test outcomes retain their verdict",
  async () => {
    const repo = await SandboxRepo.create();
    await repo.commitFix();
    const script = `const cp = require("node:child_process"); const result = cp.spawnSync(${JSON.stringify(FIX_COMMAND[0])}, ${JSON.stringify(FIX_COMMAND.slice(1))}, { stdio: "inherit" }); process.exit(process.cwd().includes("/.devd/tmp/verify-base/") ? (result.status ?? 1) : 7);`;
    const result = await verify(repo, repo.check(fixCheck([process.execPath, "-e", script])));
    expect(result.code).toBe(0);
    expect(result.err).toContain(
      "candidate fix-check command exited with code 7; the proving test outcomes are evaluated separately",
    );
  },
  SLOW,
);

test(
  "a declared test file absent from the candidate is classified during the real base checkout",
  async () => {
    const repo = await SandboxRepo.create();
    await repo.commitFix();
    const config = loadRepoConfig(join(repo.dir, ".devd", "config.json"));
    if (!config.ok) throw new Error("repo config unavailable");
    const clock = new SupervisedClock(1000);
    const opened = Store.open(join(repo.home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("store unavailable");
    try {
      const base = await repo.git(["merge-base", "HEAD", "main"]);
      const head = await repo.git(["rev-parse", "HEAD"]);
      const tree = await repo.git(["rev-parse", "HEAD^{tree}"]);
      const result = await baseRun(
        {
          root: repo.dir,
          config: config.value,
          deps: {
            clock,
            logger: new MemoryLogger(clock),
            env: repo.env(),
            store: opened.value,
            lockDir: repo.scratch,
            notice: () => {},
          },
        },
        { base, head, tree },
        {
          command: [process.execPath, ...FIX_COMMAND.slice(1)],
          test_files: ["test/missing.test.ts"],
        },
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("missing file unexpectedly accepted");
      expect(result.error).toMatchObject({
        kind: "no-proof",
        subtype: "test-file-absent",
        side: "base",
      });
      expect(await worktreeCount(repo)).toBe(1);
    } finally {
      opened.value.close();
    }
  },
  SLOW,
);

test(
  "a real failing candidate reports head side, count and next action",
  async () => {
    const repo = await SandboxRepo.create();
    await repo.commitFix();
    repo.write(
      "src/math.ts",
      "export function add(a: number, b: number): number { return a - b; }\n",
    );
    await repo.commitAll("candidate still fails the fix check");
    repo.config({
      verify: {
        targeted_cmd: `${process.execPath} test --test-name-pattern zero {files}`,
        test_globs: ["test/**/*.test.ts"],
      },
    });
    const check = fixCheck();
    const res = await verify(repo, repo.check(check));
    expect(res.code).toBe(1);
    expect(res.err).toContain("fails-on-head");
    expect(res.err).toContain("stage 1 (static); side: head");
    expect(res.err).toContain("counted: yes; failed 1");
    expect(res.err).toContain("next: correct the issue and rerun verification");
  },
  SLOW,
);
