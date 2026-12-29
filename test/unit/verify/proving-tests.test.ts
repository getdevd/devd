import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { readJunit } from "../../../src/verify/junit.ts";
import type { Ctx } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loaded inside each test so a base without the code fails by assertion. */
async function loaded() {
  const mod = await import("../../../src/verify/verify.ts");
  expect(mod.provingTests).toBeDefined();
  return mod;
}

type Body = "pass" | "assert" | "throw" | "error" | "skip";

const BUN_BODY: Record<Body, string> = {
  pass: "",
  assert: '<failure type="AssertionError" message="expect(received).toBe(expected)"/>',
  throw: '<failure type="TypeError" message="nope"/>',
  error: '<error message="boom"/>',
  skip: "<skipped/>",
};
const PYTEST_BODY: Record<Body, string> = {
  ...BUN_BODY,
  assert: '<failure message="assert 1 == 2">x.py:1: AssertionError</failure>',
  throw: '<failure message="ValueError: nope">x.py:1: ValueError</failure>',
};

/** The shape `bun test --reporter=junit` writes: a file suite that holds a describe suite. */
function bunReport(tests: Record<string, Body>): string {
  const cases = Object.entries(tests)
    .map(([name, body]) => `<testcase name="${name}">${BUN_BODY[body]}</testcase>`)
    .join("");
  return `<testsuites><testsuite name="test/x.test.ts"><testsuite name="outer">${cases}</testsuite></testsuite></testsuites>`;
}
const bunId = (name: string) => `test/x.test.ts > outer > ${name}`;

/** The shape pytest writes: one flat suite, and the module in `classname`. */
function pytestReport(tests: Record<string, Body>): string {
  const cases = Object.entries(tests)
    .map(
      ([name, body]) =>
        `<testcase classname="tests.test_x" name="${name}">${PYTEST_BODY[body]}</testcase>`,
    )
    .join("");
  return `<testsuites><testsuite name="pytest">${cases}</testsuite></testsuites>`;
}
const pytestId = (name: string) => `tests.test_x > ${name}`;

const FORMS: [string, typeof bunReport, typeof bunId][] = [
  ["Bun", bunReport, bunId],
  ["pytest", pytestReport, pytestId],
];
const CRASHES: Body[] = ["error", "throw"];

async function proving(xml: string) {
  const { provingTests } = await loaded();
  const report = readJunit(xml);
  if (!report.ok) throw new Error(report.error);
  return provingTests(report.value);
}

describe.each(FORMS)("provingTests on a %s report", (_form, report, id) => {
  test("the one test that fails by assertion is the proving test", async () => {
    const res = await proving(report({ old: "pass", fixed: "assert", idle: "skip" }));
    expect(res).toEqual({ ok: true, value: [id("fixed")] });
  });

  test("each test that fails by assertion is a proving test", async () => {
    const res = await proving(report({ one: "assert", old: "pass", two: "assert" }));
    expect(res).toEqual({ ok: true, value: [id("one"), id("two")] });
  });

  test("a report where each test passes proves no fix", async () => {
    const res = await proving(report({ old: "pass", other: "pass" }));
    expect(res).toEqual({
      ok: false,
      error: { kind: "passes-on-base", ids: [id("old"), id("other")] },
    });
  });

  test.each(CRASHES)(
    "an assertion failure next to a test that ends in %s is no proof",
    async (crash) => {
      const res = await proving(report({ fixed: "assert", crashed: crash }));
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error("expected a refusal");
      expect(res.error).toMatchObject({
        kind: "no-proof",
        side: "base",
        subtype: "unrelated-failure",
      });
      const detail = res.error.kind === "no-proof" ? res.error.detail : "";
      expect(detail).toContain("unrelated failures: 1; suite problems: 0");
      expect(detail).toContain(`unrelated base failures:\n  ${id("crashed")}`);
      expect(detail).not.toContain("fixed");
    },
  );
});

describe("provingTests", () => {
  test("a suite problem makes an assertion failure no proof", async () => {
    const res = await proving(
      '<testsuites><testsuite name="pytest" errors="1">' +
        `<testcase classname="tests.test_x" name="fixed">${PYTEST_BODY.assert}</testcase>` +
        "</testsuite></testsuites>",
    );
    expect(!res.ok && res.error).toMatchObject({ kind: "no-proof", subtype: "unrelated-failure" });
    const detail = !res.ok && res.error.kind === "no-proof" ? res.error.detail : "";
    expect(detail).toContain("unrelated failures: 0; suite problems: 1");
  });

  test("a report that holds only skipped tests proves no fix", async () => {
    const res = await proving(bunReport({ idle: "skip" }));
    expect(res).toEqual({ ok: false, error: { kind: "passes-on-base", ids: [bunId("idle")] } });
  });

  test("a test with a pass among its base runs is not a proving test", async () => {
    const flaky =
      '<testsuites><testsuite name="pytest">' +
      '<testcase classname="tests.test_x" name="flaky"></testcase>' +
      `<testcase classname="tests.test_x" name="flaky">${PYTEST_BODY.assert}</testcase>` +
      "</testsuite></testsuites>";
    expect(await proving(flaky)).toEqual({
      ok: false,
      error: { kind: "passes-on-base", ids: [pytestId("flaky")] },
    });
  });

  test("the passes-on-base text holds the test count and no test name", async () => {
    const { describeVerifyError } = await loaded();
    const text = describeVerifyError({ kind: "passes-on-base", ids: ["name-one", "name-two"] });
    expect(text).toBe(
      "no test fails by assertion on the base commit, so the tests prove no fix (2 test(s) in the base report)",
    );
  });

  test("the fails-on-head text names at most 20 tests and cuts a long id", async () => {
    const { describeVerifyError } = await loaded();
    const long = "z".repeat(201);
    const names = [
      long,
      ...Array.from({ length: 20 }, (_, n) => `id-${String(n).padStart(2, "0")}`),
    ];
    const outcomes = (ids: string[]) => {
      const map: Record<string, "failure"> = {};
      for (const id of ids) map[id] = "failure";
      return map;
    };
    const text = describeVerifyError({ kind: "fails-on-head", outcomes: outcomes(names) });
    expect(text).toStartWith("these tests do not pass on HEAD: id-00 (failure), id-01 (failure)");
    expect(text).toEndWith("id-19 (failure), …[list truncated]");
    expect(text).not.toContain("z");
    const cut = describeVerifyError({ kind: "fails-on-head", outcomes: outcomes([long]) });
    expect(cut).toEndWith(`: ${"z".repeat(200)}…[truncated]`);
    const control = describeVerifyError({
      kind: "fails-on-head",
      outcomes: outcomes(["a\u001b[31mb\nc"]),
    });
    expect(control).toEndWith(": a\ufffd[31mb\ufffdc (failure)");
  });
});

const PROOF = "stub-proof";
const TEST_FILE = "tests/test_x.py";
const KEYS = { base: "b".repeat(40), head: "a".repeat(40), tree: "c".repeat(40) };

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

/** The files a stubbed command writes or removes: the report of its side, and base checkouts. */
function sideEffects(argv: readonly string[], cwd: string, root: string, xml: Sides) {
  if (argv[0] === PROOF) {
    mkdirSync(join(cwd, ".devd"), { recursive: true });
    writeFileSync(join(cwd, ".devd", "junit.xml"), cwd === root ? xml.head : xml.base);
  }
  if (argv[0] !== "git" || !argv.includes("worktree")) return;
  if (argv.includes("add")) {
    mkdirSync(argv[argv.indexOf("--detach") + 1] ?? "", { recursive: true });
  }
  if (argv.includes("remove")) rmSync(argv.at(-1) ?? "", { recursive: true, force: true });
}

function gitAnswer(argv: readonly string[], root: string): string {
  if (argv.includes("--git-common-dir")) return join(root, ".git");
  return argv.includes("cat-file") ? "blob" : "";
}

type Sides = { base: string; head: string };

/** The verdict of a fix check whose command writes `xml.base` on the base and `xml.head` at HEAD. */
async function verdict(xml: Sides) {
  const { fixVerdict, readCheck, resolveCheck } = await loaded();
  const root = tempDir("proving-verdict-");
  const clock = new FakeClock(1_000);
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    sideEffects(argv, o.cwd ?? root, root, xml);
    return {
      pid: 2_147_483_646,
      stdout: stream(argv[0] === "git" ? gitAnswer(argv, root) : ""),
      stderr: stream(""),
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
    };
  });
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const path = join(root, "check.json");
  writeFileSync(path, JSON.stringify({ fix_check: { command: [PROOF], test_files: [TEST_FILE] } }));
  const read = readCheck(path);
  if (!read.ok) throw new Error("the check file is refused");
  const check = resolveCheck(read.value, {});
  if (!check.ok || check.value.class !== "fix_check") throw new Error("the check is refused");
  const ctx: Ctx = {
    deps: {
      clock,
      logger: new MemoryLogger(clock),
      env: {},
      store: store.value,
      lockDir: root,
      notice: () => {},
    },
    root,
    config: RepoConfig.parse({ lint: ["true"], test: ["true"], test_report: ".devd/junit.xml" }),
  };
  return fixVerdict(ctx, KEYS, check.value.fix);
}

describe.each(FORMS)("fixVerdict on %s reports", (_form, report, id) => {
  test("a check with no ids passes on the one test that fails by assertion on the base and passes at HEAD", async () => {
    const v = await verdict({
      base: report({ old: "pass", fixed: "assert" }),
      head: report({ old: "pass", fixed: "pass" }),
    });
    expect(v.error).toBeNull();
    expect(v.base).toEqual({ [id("fixed")]: "assertion-failure" });
    expect(v.head).toEqual({ [id("fixed")]: "passed" });
  });

  test("a check whose tests all pass on the base is refused as passes-on-base", async () => {
    const xml = report({ old: "pass", other: "pass" });
    const v = await verdict({ base: xml, head: xml });
    expect(v).toEqual({
      error: { kind: "passes-on-base", ids: [id("old"), id("other")] },
      base: null,
      head: null,
    });
  });

  test("an assertion failure and an error test on the base are no proof", async () => {
    const v = await verdict({
      base: report({ fixed: "assert", crashed: "error" }),
      head: report({ fixed: "pass", crashed: "pass" }),
    });
    expect(v.error).toMatchObject({ kind: "no-proof", side: "base", subtype: "unrelated-failure" });
    expect(v.base).toBeNull();
    expect(v.head).toBeNull();
  });

  test("two base assertion failures, one still failing at HEAD: the refusal names only that test", async () => {
    const { describeVerifyError } = await loaded();
    const v = await verdict({
      base: report({ mended: "assert", broken: "assert" }),
      head: report({ mended: "pass", broken: "assert" }),
    });
    expect(v.error).toEqual({
      kind: "fails-on-head",
      outcomes: { [id("broken")]: "assertion-failure" },
    });
    if (v.error === null) throw new Error("expected a refusal");
    const text = describeVerifyError(v.error);
    expect(text).toContain(id("broken"));
    expect(text).not.toContain(id("mended"));
    expect(v.head).toEqual({ [id("mended")]: "passed", [id("broken")]: "assertion-failure" });
  });
});

test("the source holds no missing-id refusal and no no-test-ids error", () => {
  const src = join(import.meta.dir, "../../../src");
  const files = readdirSync(src, { withFileTypes: true, recursive: true }).filter((e) =>
    e.isFile(),
  );
  expect(files.length).toBeGreaterThan(50);
  const holding = files
    .map((e) => join(e.parentPath, e.name))
    .filter((path) => /missing-id|no-test-ids/.test(readFileSync(path, "utf8")));
  expect(holding).toEqual([]);
});
