import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("MOX-1");
const TEST_FILE = "test/math.test.ts";
const ID = `${TEST_FILE} > adds two numbers`;
const REPORT = ".devd/junit.xml";
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const COMMANDS = {
  lint: "stub-lint",
  test: "stub-test",
  proof: "stub-proof",
  targeted: "stub-targeted",
};

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

type How = "pass" | "fail";
type Setup = {
  lint?: "ok" | "fail";
  base?: How | "no-report";
  head?: How;
  extra?: number;
  /** Declare no behaviour change: no proving tests run. */
  noBehaviour?: boolean;
};

/** The report of one side: the named test, then `extra` more test cases that behave the same. */
const report = (how: How, extra = 0) => {
  const failure = how === "fail" ? '<failure type="AssertionError" message="expected 5"/>' : "";
  const names = ["adds two numbers", ...Array.from({ length: extra }, (_, i) => `case ${i}`)];
  const cases = names.map((name) => `<testcase name="${name}">${failure}</testcase>`).join("");
  return `<testsuites><testsuite name="${TEST_FILE}">${cases}</testsuite></testsuites>`;
};

/** The git answers verify needs, by the first git argument. */
function gitAnswer(args: readonly string[], root: string): string {
  switch (args[0]) {
    case "rev-parse":
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("--git-common-dir")) return join(root, ".git");
      if (args.includes("--quiet")) return "";
      if (args.includes("HEAD^{tree}")) return args.includes("HEAD") ? `${HEAD}\n${TREE}` : TREE;
      return HEAD;
    case "merge-base":
      return "b".repeat(40);
    case "ls-tree":
      return TEST_FILE;
    case "cat-file":
      return "blob";
    default:
      return "";
  }
}

/** Runs a git stub: answers the query and makes or removes the base checkout directory. */
function gitStub(args: readonly string[], root: string): string {
  const [verb, sub] = args;
  if (verb === "worktree" && sub === "add") {
    mkdirSync(args[args.indexOf("--detach") + 1] ?? "", { recursive: true });
  }
  if (verb === "worktree" && sub === "remove") {
    rmSync(args.at(-1) ?? "", { recursive: true, force: true });
  }
  return gitAnswer(args, root);
}

/** Runs the fix-check stub: writes the report of the side `cwd` is. */
function proofStub(cwd: string, root: string, setup: Setup): void {
  const how = cwd === root ? (setup.head ?? "pass") : (setup.base ?? "fail");
  if (how === "no-report") return;
  mkdirSync(join(cwd, ".devd"), { recursive: true });
  writeFileSync(join(cwd, ".devd", "junit.xml"), report(how, setup.extra));
}

/** Replaces Bun.spawn: git, lint, test and the fix-check command are stubs that log their step. */
function fakeSpawn(root: string, steps: string[], setup: Setup) {
  Reflect.set(Bun, "spawn", (argv: string[], opts: { cwd?: string }) => {
    const [cmd = "", ...args] = argv;
    const step = Object.entries(COMMANDS).find(([, name]) => name === cmd)?.[0];
    if (step !== undefined) steps.push(step);
    if (step === "proof") proofStub(opts.cwd ?? root, root, setup);
    const out = cmd === "git" ? gitStub(args, root) : "";
    const code = step === "lint" && setup.lint === "fail" ? 1 : 0;
    return {
      pid: 2_147_483_646,
      stdout: stream(out),
      stderr: stream(""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  });
}

async function run(setup: Setup) {
  const root = tempDir("cheap-first-");
  const home = tempDir("cheap-first-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: [COMMANDS.lint],
      test: [COMMANDS.test],
      test_report: REPORT,
      verify: { targeted_cmd: `${COMMANDS.targeted} {files}`, test_globs: ["test/**/*.test.ts"] },
    }),
  );
  const check = join(home, "check.json");
  writeFileSync(
    check,
    JSON.stringify(
      setup.noBehaviour === true
        ? { no_behaviour: "a docs change" }
        : {
            fix_check: { command: [COMMANDS.proof], test_files: [TEST_FILE] },
            targeted_tests: [TEST_FILE],
          },
    ),
  );
  const steps: string[] = [];
  fakeSpawn(root, steps, setup);
  const clock = new FakeClock(1_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  expect(verifyCard).toBeDefined();
  try {
    const outcome = await verifyCard(
      { card: CARD, checkPath: check, cwd: root },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
      },
    );
    const stored =
      store.value.getVerification(CARD, "b".repeat(40), TREE, "static")?.result ?? null;
    const attempt = store.value.eventsOfKind("verify.attempt").at(-1)?.data ?? null;
    return { outcome, steps, stored, attempt };
  } finally {
    store.value.close();
  }
}

describe("stage 1 runs the cheap checks first", () => {
  test("no-proof before the gate", async () => {
    const { outcome, steps } = await run({ base: "pass" });
    expect(outcome.error?.kind).toBe("passes-on-base");
    expect(steps).toEqual(["lint", "targeted", "proof"]);
  });

  test("the attempt event of a no-proof end names the side and subtype", async () => {
    const { outcome, attempt } = await run({ base: "no-report" });
    expect(outcome.error?.kind).toBe("no-proof");
    expect(attempt).toMatchObject({ error_code: "no-proof", no_proof: "base:absent-report" });
  });

  test("the attempt event of any other end has a null no_proof", async () => {
    const failed = await run({ lint: "fail" });
    expect(failed.attempt).toMatchObject({ error_code: "lint-failed", no_proof: null });
    const passed = await run({});
    expect(passed.attempt).toMatchObject({ error_code: null, no_proof: null });
  });

  test("lint before proof", async () => {
    const { outcome, steps } = await run({ lint: "fail" });
    expect(outcome.error?.kind).toBe("lint-failed");
    expect(steps).toEqual(["lint"]);
  });

  test("head proof before the gate", async () => {
    const { outcome, steps } = await run({ head: "fail" });
    expect(outcome.error?.kind).toBe("fails-on-head");
    expect(steps).toEqual(["lint", "targeted", "proof", "proof"]);
  });

  test("the attempt event of a passed run names its passed proving tests", async () => {
    const { attempt } = await run({});
    expect(attempt).toMatchObject({ outcome: "passed", head_passed: [ID] });
  });

  test("the attempt event of a run with no proving tests names none", async () => {
    const { attempt } = await run({ noBehaviour: true });
    expect(attempt).toMatchObject({ outcome: "passed", head_passed: [] });
  });

  test("the attempt event names no more than 200 proving tests", async () => {
    const at200 = await run({ extra: 199 });
    expect(at200.stored?.head_outcomes).toBeDefined();
    expect(at200.attempt?.head_passed).toHaveLength(200);
    const over = await run({ extra: 200 });
    expect(over.attempt).toMatchObject({ outcome: "passed" });
    expect(over.attempt).not.toHaveProperty("head_passed");
  });

  test("step order", async () => {
    const { outcome, steps, stored } = await run({});
    expect(steps).toEqual(["lint", "targeted", "proof", "proof"]);
    expect(outcome.error).toBeNull();
    expect(stored).toMatchObject({
      passed: true,
      error_code: null,
      class: "fix_check",
      base_outcomes: { [ID]: "assertion-failure" },
      head_outcomes: { [ID]: "passed" },
    });
  });
});
