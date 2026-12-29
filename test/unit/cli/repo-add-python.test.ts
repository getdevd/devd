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
const written = (root: string) => JSON.parse(readFileSync(cfgOf(root), "utf8"));
const have = async () => "1.0";
const nothing = async () => null;
const probe = (missing: string) => async (c: string) => (c === missing ? null : "1.0");

function repo(files: Record<string, string>) {
  const root = tempDir("repo-add-python-");
  for (const [f, body] of Object.entries(files)) writeFileSync(join(root, f), body);
  return root;
}

const REQ = "# tools\npytest==8.0\nruff>=0.5\n";
const PIP_TOML = '[project]\nname = "p"\ndependencies = ["pytest", "ruff"]\n';
const POETRY_TOML =
  '[tool.poetry.dependencies]\npython = "^3.11"\n[tool.poetry.group.dev.dependencies]\npytest = "^8"\nruff = "^0.5"\n';
const GLOBS = ["**/test_*.py", "**/*_test.py"];
const RELEASE = { mode: "merge", authority: "em" };
const PIP_TEST = [".venv/bin/pytest", "--junitxml=.devd/test-report.xml"];
const POETRY_TEST = ["poetry", "run", "pytest", "--junitxml=.devd/test-report.xml"];
const PIP = (setup: string) => ({
  lint: [".venv/bin/ruff", "check", "."],
  test: PIP_TEST,
  setup: ["sh", "-c", setup],
  test_report: ".devd/test-report.xml",
  default_branch: "main",
  verify: { targeted_cmd: `${PIP_TEST.join(" ")} {files}`, test_globs: GLOBS },
  release: RELEASE,
});
const POETRY = {
  lint: ["poetry", "run", "ruff", "check", "."],
  test: POETRY_TEST,
  setup: ["poetry", "install", "--no-interaction"],
  test_report: ".devd/test-report.xml",
  default_branch: "main",
  verify: { targeted_cmd: `${POETRY_TEST.join(" ")} {files}`, test_globs: GLOBS },
  release: RELEASE,
};
const VENV = "python3 -m venv .venv && .venv/bin/pip install";

describe("repo add: pip and poetry", () => {
  const written_: [string, Record<string, string>, unknown][] = [
    ["pip requirements.txt", { "requirements.txt": REQ }, PIP(`${VENV} -r requirements.txt`)],
    ["pip pyproject only", { "pyproject.toml": PIP_TOML }, PIP(`${VENV} -e .`)],
    [
      "pip ruff table",
      { "requirements.txt": "pytest\n", "pyproject.toml": "[tool.ruff]\n" },
      PIP(`${VENV} -r requirements.txt`),
    ],
    ["poetry", { "poetry.lock": "", "pyproject.toml": POETRY_TOML }, POETRY],
    [
      "poetry project dependencies",
      { "poetry.lock": "", "pyproject.toml": '[project]\ndependencies = ["pytest", "ruff"]\n' },
      POETRY,
    ],
  ];
  for (const [name, files, expected] of written_) {
    test(`${name}: writes exactly the keys, which parse and pass the verify check`, async () => {
      const root = repo(files);
      const r = await add(root, { version: have, gate: writesReport(root) });
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(written(root)).toEqual(expected);
      expect(written(root).verify.targeted_cmd).toContain(" {files}");
      const loaded = loadRepoConfig(cfgOf(root));
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      const check: Parameters<typeof checkTargeted>[0] = {
        class: "fix_check",
        targeted: ["tests/a/test_x.py"],
        fix: { test_files: [] },
      };
      expect(checkTargeted(check, ["tests/a/test_x.py"], loaded.value).ok).toBe(true);
    });
  }

  const PIP_URL = "install python3: https://www.python.org/downloads/";
  const POETRY_URL = "install poetry: https://python-poetry.org/docs/#installation";
  const refusals: [string, Record<string, string>, string, string][] = [
    [
      "two managers",
      { "poetry.lock": "", "requirements.txt": REQ, "pyproject.toml": POETRY_TOML },
      "",
      "two Python managers: poetry.lock and requirements.txt; remove one",
    ],
    ["poetry without pyproject", { "poetry.lock": "" }, "", "no pyproject.toml"],
    [
      "pytest only in requirements-dev.txt",
      { "requirements.txt": "pytest-cov\nruff\n", "requirements-dev.txt": "pytest\n" },
      "",
      "test runner not supported yet: none",
    ],
    [
      "pytest only in an optional poetry group",
      {
        "poetry.lock": "",
        "pyproject.toml":
          '[tool.poetry.group.test]\noptional = true\n[tool.poetry.group.test.dependencies]\npytest = "^8"\n[tool.ruff]\n',
      },
      "",
      "test runner not supported yet: none",
    ],
    [
      "pytest only in project optional-dependencies",
      {
        "pyproject.toml":
          '[project]\ndependencies = ["x"]\n[project.optional-dependencies]\ntest = ["pytest"]\n[tool.ruff]\n',
      },
      "",
      "test runner not supported yet: none",
    ],
    [
      "ruff only in requirements-dev.txt",
      { "requirements.txt": "pytest\n", "requirements-dev.txt": "ruff\n" },
      "",
      "no lint tool: add ruff",
    ],
    [
      "poetry without ruff",
      { "poetry.lock": "", "pyproject.toml": '[project]\ndependencies = ["pytest"]\n' },
      "",
      "no lint tool: add ruff",
    ],
    ["python3 missing", { "requirements.txt": REQ }, "python3", PIP_URL],
    ["poetry missing", { "poetry.lock": "", "pyproject.toml": POETRY_TOML }, "poetry", POETRY_URL],
    [
      "tool check runs last",
      { "requirements.txt": "pytest-cov\n" },
      "python3",
      "test runner not supported yet: none",
    ],
  ];
  for (const [name, files, missing, text] of refusals) {
    test(`refuses ${name} with the exact text and writes no file`, async () => {
      const root = repo(files);
      const r = await add(root, { version: probe(missing), gate: writesReport(root) });
      expect(r.code).not.toBe(0);
      expect(r.err).toBe(`devd repo add: ${text}\n`);
      expect(existsSync(cfgOf(root))).toBe(false);
    });
  }

  test("a repo that is not Python takes the earlier path", async () => {
    const root = repo({ "pyproject.toml": "[tool.poetry]\n" });
    const r = await add(root, { version: nothing, gate: writesReport(root) });
    expect(r.code).not.toBe(0);
    expect(r.out).toBe("");
    expect(r.err).toBe(
      `devd repo add: ${root} has no package.json; only bun, npm and pnpm repos are supported\n`,
    );
    expect(existsSync(cfgOf(root))).toBe(false);
  });

  test("a bun repo with a Python-looking pyproject keeps the bun config", async () => {
    const root = repo({
      "bun.lock": "",
      "package.json": JSON.stringify({ scripts: { test: "bun test" } }),
      "pyproject.toml": PIP_TOML,
    });
    const r = await add(root, { version: nothing, gate: writesReport(root) });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`repo add: wrote ${cfgOf(root)}\n`);
    expect(written(root)).toEqual({
      lint: ["bun", "run", "lint"],
      test: ["bun", "test"],
      setup: ["bun", "install", "--frozen-lockfile"],
      test_report: ".devd/test-report.json",
      default_branch: "main",
      verify: { targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] },
      release: RELEASE,
    });
  });

  test("uv.lock keeps the uv path even with poetry.lock and requirements.txt", async () => {
    const root = repo({
      "uv.lock": "",
      "poetry.lock": "",
      "requirements.txt": REQ,
      "pyproject.toml": '[project]\ndependencies = ["pytest"]\n[tool.ruff]\n',
    });
    const r = await add(root, { version: have, gate: writesReport(root) });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`repo add: wrote ${cfgOf(root)}\n`);
    expect(written(root)).toEqual({
      lint: ["uv", "run", "ruff", "check", "."],
      test: ["uv", "run", "pytest", "--junitxml=.devd/test-report.xml"],
      setup: ["uv", "sync", "--frozen"],
      test_report: ".devd/test-report.xml",
      default_branch: "main",
      verify: {
        targeted_cmd: "uv run pytest --junitxml=.devd/test-report.xml {files}",
        test_globs: GLOBS,
      },
      release: RELEASE,
    });
  });

  test("the gate runs once and prints pass; no report fails", async () => {
    const root = repo({ "requirements.txt": REQ });
    const clock = new FakeClock();
    let calls = 0;
    const gate = async (r: string, c: { test_report?: string | undefined }) => {
      calls++;
      clock.advance(2500);
      return writesReport(root)(r, c);
    };
    const pass = await add(root, { version: have, gate }, clock);
    expect(pass.code).toBe(0);
    expect(calls).toBe(1);
    expect(pass.out).toContain("gate pass in 2.5 s");
    rmSync(cfgOf(root));
    const none = await add(root, { version: have, gate: async () => ({ ok: true, detail: "" }) });
    expect(none.code).not.toBe(0);
    expect(none.err).toContain("no test report");
  });
});

const TEST_FILE = "tests/a/test_x.py";
const CARD = CardId.parse("MOX-1");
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

function fakeSpawn(root: string, calls: string[][]) {
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    const [cmd = "", verb, sub, ...rest] = argv;
    const cwd = o.cwd ?? root;
    if (argv.some((a) => a.endsWith("pytest"))) {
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

describe("devd verify on a pip repo add config", () => {
  test("runs the targeted command with the declared path", async () => {
    const root = repo({ "requirements.txt": REQ });
    expect((await add(root, { version: have, gate: writesReport(root) })).code).toBe(0);
    const home = tempDir("repo-add-python-home-");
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
          command: PIP_TEST,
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
    expect(calls[0]).toEqual([...PIP_TEST, TEST_FILE]);
    store.value.close();
  });
});
