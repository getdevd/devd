import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RepoAddIo } from "../../../src/cli/deps.ts";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadRepoConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { checkTargeted } from "../../../src/verify/targeted.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

async function add(root: string, io: RepoAddIo, clock = new FakeClock()) {
  const out: string[] = [];
  const errs: string[] = [];
  const deps = {
    ...depsFor(
      { home: root, clock },
      (t) => out.push(t),
      (t) => errs.push(t),
    ),
    cwd: root,
    repoAdd: { isTTY: () => false, ...io },
  };
  const code = await repoCommand(["add", root, "--default-branch", "main"], deps);
  return { code, out: out.join(""), err: errs.join("") };
}

const writesReport =
  (root: string) => async (_r: string, cfg: { test_report?: string | undefined }) => {
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(join(root, cfg.test_report ?? ""), "<testsuites/>");
    return { ok: true, detail: "" };
  };
const cfgOf = (root: string) => join(root, ".devd", "config.json");

const PYTEST = ["uv", "run", "pytest", "--junitxml=.devd/test-report.xml"];
const TEST_FILE_PY = "tests/a/test_x.py";
const UV_OK = async () => "uv 0.5.0";
const UV_MISSING = async () => null;
const MIN = '[project]\nname = "p"\ndependencies = ["pytest>=8"]\n[tool.ruff]\nline-length = 100\n';

function repo(files: Record<string, string>) {
  const root = tempDir("repo-add-uv-");
  for (const [f, body] of Object.entries(files)) writeFileSync(join(root, f), body);
  return root;
}
const uvRepo = (pyproject = MIN, extra: Record<string, string> = {}) =>
  repo({ "uv.lock": "", "pyproject.toml": pyproject, ...extra });

const EXPECTED = {
  lint: ["uv", "run", "ruff", "check", "."],
  test: PYTEST,
  setup: ["uv", "sync", "--frozen"],
  test_report: ".devd/test-report.xml",
  default_branch: "main",
  verify: {
    targeted_cmd: `${PYTEST.join(" ")} {files}`,
    test_globs: ["**/test_*.py", "**/*_test.py"],
  },
  release: { mode: "merge", authority: "em" },
};

describe("repo add: uv", () => {
  test("writes exactly the keys, which parse and pass the verify check", async () => {
    const root = uvRepo();
    const r = await add(root, { version: UV_OK, gate: writesReport(root) });
    expect(r.code).toBe(0);
    const written = JSON.parse(readFileSync(cfgOf(root), "utf8"));
    expect(written).toEqual(EXPECTED);
    expect(written.verify.targeted_cmd).toContain(" {files}");
    const loaded = loadRepoConfig(cfgOf(root));
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const check: Parameters<typeof checkTargeted>[0] = {
      class: "fix_check",
      targeted: [TEST_FILE_PY],
      fix: { test_files: [] },
    };
    expect(checkTargeted(check, [TEST_FILE_PY], loaded.value).ok).toBe(true);
  });

  const variants: [string, string, Record<string, string>][] = [
    [
      "pytest in tool.uv dev-dependencies",
      '[tool.uv]\ndev-dependencies = ["Pytest_Cov", "PyTest>=8"]\n[tool.ruff]\n',
      {},
    ],
    [
      "pytest in dependency-groups",
      '[dependency-groups]\ndev = [{include-group = "x"}, "pytest[x]>=8 ; python_version > \'3\'"]\n[tool.ruff]\n',
      {},
    ],
    [
      "pytest in optional-dependencies",
      '[project.optional-dependencies]\ntest = ["pytest"]\n[tool.ruff]\n',
      {},
    ],
    ["ruff only in ruff.toml", '[project]\ndependencies = ["pytest"]\n', { "ruff.toml": "" }],
    ["ruff only in .ruff.toml", '[project]\ndependencies = ["pytest"]\n', { ".ruff.toml": "" }],
    ["ruff only as a dependency", '[project]\ndependencies = ["pytest", "ruff==0.5"]\n', {}],
  ];
  for (const [name, toml, extra] of variants) {
    test(`writes the config with ${name}`, async () => {
      const root = uvRepo(toml, extra);
      const r = await add(root, { version: UV_OK, gate: writesReport(root) });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(JSON.parse(readFileSync(cfgOf(root), "utf8"))).toEqual(EXPECTED);
    });
  }

  test("the gate runs once and prints pass; no report fails", async () => {
    const root = uvRepo();
    const clock = new FakeClock();
    let calls = 0;
    const gate = async (r: string, c: { test_report?: string | undefined }) => {
      calls++;
      clock.advance(2500);
      return writesReport(root)(r, c);
    };
    const pass = await add(root, { version: UV_OK, gate }, clock);
    expect(pass.code).toBe(0);
    expect(calls).toBe(1);
    expect(pass.out).toContain("gate pass in 2.5 s");
    rmSync(cfgOf(root));
    const none = await add(root, { version: UV_OK, gate: async () => ({ ok: true, detail: "" }) });
    expect(none.code).not.toBe(0);
    expect(none.err).toContain("no test report");
  });

  const URL = "https://docs.astral.sh/uv/getting-started/installation/";
  const refusals: [string, Record<string, string>, string, string][] = [
    [
      "package-lock.json",
      { "uv.lock": "", "pyproject.toml": MIN, "package-lock.json": "" },
      "",
      "two lockfiles: uv.lock and package-lock.json; remove one",
    ],
    [
      "pnpm-lock.yaml",
      { "uv.lock": "", "pyproject.toml": MIN, "pnpm-lock.yaml": "" },
      "",
      "two lockfiles: uv.lock and pnpm-lock.yaml; remove one",
    ],
    [
      "bun.lock",
      { "uv.lock": "", "pyproject.toml": MIN, "bun.lock": "" },
      "",
      "two lockfiles: uv.lock and bun.lock; remove one",
    ],
    [
      "bun.lockb",
      { "uv.lock": "", "pyproject.toml": MIN, "bun.lockb": "" },
      "",
      "two lockfiles: uv.lock and bun.lockb; remove one",
    ],
    [
      "npm before bun",
      { "uv.lock": "", "pyproject.toml": MIN, "bun.lock": "", "package-lock.json": "" },
      "",
      "two lockfiles: uv.lock and package-lock.json; remove one",
    ],
    ["no pyproject", { "uv.lock": "" }, "", "no pyproject.toml"],
    [
      "pytest-cov only",
      {
        "uv.lock": "",
        "pyproject.toml": '[project]\ndependencies = ["pytest-cov"]\n[tool.ruff]\n',
      },
      "",
      "test runner not supported yet: none",
    ],
    [
      "no ruff",
      { "uv.lock": "", "pyproject.toml": '[project]\ndependencies = ["pytest"]\n' },
      "",
      "no lint tool: add ruff",
    ],
    ["uv missing", { "uv.lock": "", "pyproject.toml": MIN }, "missing", `install uv: ${URL}`],
    [
      "no pytest and uv missing",
      { "uv.lock": "", "pyproject.toml": "[project]\n" },
      "missing",
      "test runner not supported yet: none",
    ],
  ];
  for (const [name, files, uv, text] of refusals) {
    test(`refuses ${name} with the exact text and writes no file`, async () => {
      const root = repo(files);
      const r = await add(root, {
        version: uv === "missing" ? UV_MISSING : UV_OK,
        gate: writesReport(root),
      });
      expect(r.code).not.toBe(0);
      expect(r.err).toBe(`devd repo add: ${text}\n`);
      expect(existsSync(cfgOf(root))).toBe(false);
    });
  }

  const VITEST = ["vitest", "run", "--reporter=junit", "--outputFile=.devd/test-report.xml"];
  const GLOBS = ["**/*.test.{ts,tsx,js,jsx,mjs,cjs}", "**/*.spec.{ts,tsx,js,jsx,mjs,cjs}"];
  const MERGE = { mode: "merge", authority: "em" };
  const NODE_PKG = JSON.stringify({
    scripts: { lint: "x", test: "vitest" },
    devDependencies: { vitest: "2" },
  });
  const BUN_EXPECTED = {
    lint: ["bun", "run", "lint"],
    test: ["bun", "test"],
    setup: ["bun", "install", "--frozen-lockfile"],
    test_report: ".devd/test-report.json",
    default_branch: "main",
    verify: { targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] },
    release: MERGE,
  };
  const others: [string, Record<string, string>, unknown][] = [
    [
      "bun",
      { "bun.lock": "", "package.json": JSON.stringify({ scripts: { test: "bun test" } }) },
      BUN_EXPECTED,
    ],
    [
      "npm",
      { "package-lock.json": "", "package.json": NODE_PKG },
      {
        lint: ["npm", "run", "lint"],
        test: ["npx", ...VITEST],
        setup: ["npm", "ci"],
        test_report: ".devd/test-report.xml",
        default_branch: "main",
        verify: { targeted_cmd: `npx ${VITEST.join(" ")} {files}`, test_globs: GLOBS },
        release: MERGE,
      },
    ],
    [
      "pnpm",
      { "pnpm-lock.yaml": "", "package.json": NODE_PKG },
      {
        lint: ["pnpm", "run", "lint"],
        test: ["pnpm", "exec", ...VITEST],
        setup: ["pnpm", "install", "--frozen-lockfile"],
        test_report: ".devd/test-report.xml",
        default_branch: "main",
        verify: { targeted_cmd: `pnpm exec ${VITEST.join(" ")} {files}`, test_globs: GLOBS },
        release: MERGE,
      },
    ],
  ];
  for (const [name, files, expected] of others) {
    test(`${name}: the config is unchanged with a probe that reports uv missing`, async () => {
      const root = repo({ ...files, "pyproject.toml": MIN });
      const r = await add(root, {
        version: async (c) => (c === "uv" ? null : c === "node" ? "v20.1.0" : "10.2.0"),
        gate: writesReport(root),
      });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(JSON.parse(readFileSync(cfgOf(root), "utf8"))).toEqual(expected);
    });
  }
});

const PY_FILE = "tests/a/test_x.py";
const CARD = CardId.parse("MOX-1");
const TEST_FILE = PY_FILE;
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const BASE = "b".repeat(40);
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
    case "ls-tree":
      return TEST_FILE;
    case "cat-file":
      return "blob";
    default:
      return "";
  }
}

function worktree(argv: string[], sub: string | undefined, rest: string[]) {
  if (sub === "add") mkdirSync(argv[argv.indexOf("--detach") + 1] ?? "", { recursive: true });
  if (sub === "remove") rmSync(rest.at(-1) ?? argv.at(-1) ?? "", { recursive: true, force: true });
}

/** Replaces Bun.spawn: pytest calls are recorded and write a report, failed in a base checkout. */
function fakeSpawn(root: string, calls: string[][]) {
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    const [cmd = "", verb, sub, ...rest] = argv;
    const cwd = o.cwd ?? root;
    if (argv.includes("pytest")) {
      calls.push(argv);
      mkdirSync(join(cwd, ".devd"), { recursive: true });
      const failure =
        cwd === root
          ? ""
          : '<failure message="assert 1 == 2">tests/a/test_x.py:3: AssertionError</failure>';
      writeFileSync(
        join(cwd, ".devd", "test-report.xml"),
        `<testsuites><testsuite name="pytest"><testcase classname="tests.a.test_x" name="test_ok" file="${TEST_FILE}">${failure}</testcase></testsuite></testsuites>`,
      );
    }
    if (cmd === "git" && verb === "worktree") worktree(argv, sub, rest);
    return {
      pid: 2_147_483_646,
      stdout: stream(cmd === "git" ? gitAnswer(argv.slice(1), root) : ""),
      stderr: stream(""),
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
    };
  });
}

describe("devd verify on a uv repo add config", () => {
  test("runs the targeted command with the declared path and accepts the fix", async () => {
    const root = uvRepo();
    const added = await add(root, { version: UV_OK, gate: writesReport(root) });
    expect(added.code).toBe(0);
    const home = tempDir("repo-add-uv-home-");
    const clock = new FakeClock(1_000);
    const calls: string[][] = [];
    fakeSpawn(root, calls);
    const store = Store.open(join(home, "devd.db"), clock);
    if (!store.ok) throw new Error(store.error.kind);
    const check = join(home, "check.json");
    writeFileSync(
      check,
      JSON.stringify({
        targeted_tests: [TEST_FILE],
        fix_check: {
          command: PYTEST,
          test_files: [TEST_FILE],
        },
      }),
    );
    const out = await verifyCard(
      { card: CARD, cwd: root, stage: "static", checkPath: check },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
        reviewPassed: async () => true,
      },
    );
    expect(out.error).toBeNull();
    const template: string = JSON.parse(readFileSync(cfgOf(root), "utf8")).verify.targeted_cmd;
    const expected = template.split(" ").map((t) => (t === "{files}" ? TEST_FILE : t));
    expect(calls[0]).toEqual(expected);
    expect(calls[0]?.at(-1)).toBe(TEST_FILE);
    expect(store.value.getVerification(CARD, BASE, TREE, "static")?.passed).toBe(true);
    store.value.close();
  });
});
