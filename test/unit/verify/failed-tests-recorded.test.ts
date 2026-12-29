import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("MOX-1");
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const BASE = "b".repeat(40);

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

function gitAnswer(args: readonly string[], root: string): string {
  switch (args[0]) {
    case "rev-parse":
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("--git-common-dir")) return join(root, ".git");
      if (args.includes("--quiet")) return "";
      if (args.includes("HEAD^{tree}")) return args.includes("HEAD") ? `${HEAD}\n${TREE}` : TREE;
      return HEAD;
    case "merge-base":
      return BASE;
    default:
      return "";
  }
}

const suite = (cases: string) =>
  `<testsuites><testsuite name="t.test.ts">${cases}</testsuite></testsuites>`;
const fail = (name: string) => `<testcase name="${name}"><failure message="x"/></testcase>`;
const pass = (name: string) => `<testcase name="${name}"/>`;

/**
 * Runs stage 1 and then the full stage, whose test command exits 1 and writes `written`
 * (nothing when null). `old` is a report left on disk before the full run.
 */
async function fullRun(written: string | null, old: string | null, e2e = false) {
  const root = tempDir("failed-tests-");
  const home = tempDir("failed-tests-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  const report = join(root, ".devd", "junit.xml");
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      ...(e2e ? { verify: { e2e_cmd: "stub-e2e" } } : {}),
    }),
  );
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const [cmd = "", ...args] = argv;
    const isTest = cmd === (e2e ? "stub-e2e" : "stub-test");
    if (isTest && written !== null) writeFileSync(report, written);
    const code = isTest ? 1 : 0;
    return {
      pid: 2_147_483_646,
      stdout: stream(cmd === "git" ? gitAnswer(args, root) : ""),
      stderr: stream(""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  });
  const clock = new FakeClock(1_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  try {
    const deps = {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      store: store.value,
      lockDir: join(home, "locks"),
      notice: () => {},
      reviewPassed: async () => true,
    };
    const first = await verifyCard({ card: CARD, cwd: root, checkPath: check }, deps);
    expect(first.error).toBeNull();
    if (old !== null) writeFileSync(report, old);
    const full = await verifyCard({ card: CARD, cwd: root, stage: "full" }, deps);
    expect(full.error?.kind).toBe(e2e ? "e2e-failed" : "tests-failed");
    const attempts = store.value.eventsOfKind("verify.attempt");
    return attempts.find((e) => e.data.stage === "full")?.data;
  } finally {
    store.value.close();
  }
}

test("the failed tests of the report are named, the passed one is not", async () => {
  const data = await fullRun(suite(fail("a") + pass("ok") + fail("b")), null);
  expect(data?.failed_tests).toEqual(["t.test.ts > a", "t.test.ts > b"]);
});

test("a report with no failure gives no failed_tests field", async () => {
  const data = await fullRun(suite(pass("ok")), null);
  expect(data).toBeDefined();
  expect("failed_tests" in (data ?? {})).toBe(false);
});

test("sixty failures give fifty names", async () => {
  const cases = Array.from({ length: 60 }, (_, i) => fail(`t${String(i).padStart(2, "0")}`));
  const data = await fullRun(suite(cases.join("")), null);
  expect(Array.isArray(data?.failed_tests) ? data.failed_tests.length : -1).toBe(50);
});

test("an old report is not read when the run writes none", async () => {
  const data = await fullRun(null, suite(fail("stale")));
  expect(data).toBeDefined();
  expect("failed_tests" in (data ?? {})).toBe(false);
});

test("a failed e2e command that writes a report names its failed tests", async () => {
  const data = await fullRun(suite(fail("e") + pass("ok")), null, true);
  expect(data?.failed_tests).toEqual(["t.test.ts > e"]);
});
