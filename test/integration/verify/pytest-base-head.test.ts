import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import type { Ctx } from "../../../src/verify/verify.ts";
import { exec } from "../../helpers/cli.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "tests.a.test_x > test_ok";
const B = "tests.b.test_x > test_ok";
const STEP_MS = 2_000;
// Longest chain in one verdict test: 8 setup git calls + 7 git calls in the verdict + 2 fix
// commands (base and head) = 17 calls at 2 s = 34 s, plus 3 s of setup and 5 s of cleanup = 42 s.
// Two such tests and the 2 s reportRun test (one fix command) make 86 s.
const TEST_MS = 46_000;

const report = (bFails: boolean) =>
  `<testsuites><testsuite name="pytest"><testcase classname="tests.a.test_x" name="test_ok"/>` +
  `<testcase classname="tests.b.test_x" name="test_ok">${
    bFails ? `<failure message="assert 1 == 2">x.py:1: AssertionError</failure>` : ""
  }</testcase></testsuite></testsuites>`;

const copyReport: [string, ...string[]] = [
  "sh",
  "-c",
  "mkdir -p .devd && cp report.xml .devd/junit.xml",
];

function makeCtx(root: string): Ctx {
  const clock = new SupervisedClock(1_000);
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  return {
    deps: {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      store: store.value,
      lockDir: root,
      notice: () => {},
      gitTimeoutMs: STEP_MS,
    },
    root,
    config: RepoConfig.parse({
      lint: ["true"],
      test: ["true"],
      test_report: ".devd/junit.xml",
      command_timeout_ms: STEP_MS,
    }),
  };
}

/** A repo whose base commit has a failing `tests.b` test and whose head commit has `headFails`. */
async function verdict(headFails: boolean) {
  const { fixVerdict, provingTests } = await import("../../../src/verify/verify.ts");
  expect(provingTests).toBeDefined();
  const root = tempDir("pytest-verdict-");
  const g = async (...args: string[]) => {
    const out = await exec({
      cmd: "git",
      args: ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
      cwd: root,
      timeoutMs: STEP_MS,
      purpose: "pytest base/head test git",
    });
    expect(out.exitCode).toBe(0);
    return out.stdout.trim();
  };
  await g("init", "-q");
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests/test_x.py"), "x\n");
  writeFileSync(join(root, "report.xml"), report(true));
  await g("add", ".");
  await g("commit", "-q", "-m", "base");
  const base = await g("rev-parse", "HEAD");
  writeFileSync(join(root, "report.xml"), report(headFails));
  writeFileSync(join(root, "head.txt"), "head\n");
  await g("add", ".");
  await g("commit", "-q", "-m", "head");
  const head = await g("rev-parse", "HEAD");
  return fixVerdict(
    makeCtx(root),
    { base, head, tree: head },
    { command: copyReport, test_files: ["tests/test_x.py"] },
  );
}

test(
  "verify accepts a pytest id that fails on base and passes on head",
  async () => {
    const v = await verdict(false);
    expect(v.error).toBeNull();
    expect(v.base).toEqual({ [B]: "assertion-failure" });
    expect(v.head).toEqual({ [B]: "passed" });
  },
  TEST_MS,
);

test(
  "verify refuses a pytest id that still fails on head",
  async () => {
    const v = await verdict(true);
    expect(v.error).toEqual({ kind: "fails-on-head", outcomes: { [B]: "assertion-failure" } });
  },
  TEST_MS,
);

test(
  "reportRun reads each pytest id from the report without a declared id",
  async () => {
    const { reportRun, provingTests } = await import("../../../src/verify/verify.ts");
    expect(provingTests).toBeDefined();
    const root = tempDir("pytest-ids-");
    writeFileSync(join(root, "report.xml"), report(true));
    const ctx = makeCtx(root);
    const found = await reportRun(ctx, "head", root, { command: copyReport, test_files: [] });
    if (!found.ok) throw new Error(found.error.kind);
    expect([...found.value.tests.keys()].sort()).toEqual([A, B]);
    expect(provingTests(found.value)).toEqual({ ok: true, value: [B] });
  },
  TEST_MS,
);
