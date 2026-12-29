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

type Stack = "npm" | "pnpm";
const STACKS: readonly Stack[] = ["npm", "pnpm"];
const LOCK: Record<Stack, string> = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml" };

function repo(locks: string[], pkg: unknown = null) {
  const root = tempDir("repo-add-node-");
  const body = pkg ?? {
    scripts: { lint: "eslint .", test: "vitest" },
    devDependencies: { vitest: "^2" },
  };
  writeFileSync(join(root, "package.json"), JSON.stringify(body));
  for (const f of locks) writeFileSync(join(root, f), "");
  return root;
}

const GOOD = (stack: Stack) => async (cmd: string) =>
  cmd === "node" ? "v20.1.0" : stack === "npm" ? "10.2.0" : "9.1.0";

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

const VITEST = ["vitest", "run", "--reporter=junit", "--outputFile=.devd/test-report.xml"];
const EXPECTED = (stack: Stack) => {
  const exec = stack === "npm" ? ["npx"] : ["pnpm", "exec"];
  return {
    lint: [stack, "run", "lint"],
    test: [...exec, ...VITEST],
    setup: stack === "npm" ? ["npm", "ci"] : ["pnpm", "install", "--frozen-lockfile"],
    test_report: ".devd/test-report.xml",
    default_branch: "main",
    verify: {
      targeted_cmd: `${[...exec, ...VITEST].join(" ")} {files}`,
      test_globs: ["**/*.test.{ts,tsx,js,jsx,mjs,cjs}", "**/*.spec.{ts,tsx,js,jsx,mjs,cjs}"],
    },
    release: { mode: "merge", authority: "em" },
  };
};

describe("repo add: npm and pnpm", () => {
  for (const stack of STACKS) {
    test(`${stack}: writes exactly the keys, which parse and pass the verify check`, async () => {
      const root = repo([LOCK[stack]]);
      const r = await add(root, { version: GOOD(stack), gate: writesReport(root) });
      expect(r.code).toBe(0);
      const written = JSON.parse(readFileSync(cfgOf(root), "utf8"));
      expect(written).toEqual(EXPECTED(stack));
      expect(written.verify.targeted_cmd).toContain(" {files}");
      const loaded = loadRepoConfig(cfgOf(root));
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      const check: Parameters<typeof checkTargeted>[0] = {
        class: "fix_check",
        targeted: ["test/a.test.ts"],
        fix: { test_files: [] },
      };
      expect(checkTargeted(check, ["test/a.test.ts"], loaded.value).ok).toBe(true);
    });

    test(`${stack}: the gate runs once and prints pass; no report fails`, async () => {
      const root = repo([LOCK[stack]]);
      const clock = new FakeClock();
      let calls = 0;
      const gate = async (r: string, c: { test_report?: string | undefined }) => {
        calls++;
        clock.advance(2500);
        return writesReport(root)(r, c);
      };
      const pass = await add(root, { version: GOOD(stack), gate }, clock);
      expect(pass.code).toBe(0);
      expect(calls).toBe(1);
      expect(pass.out).toContain("gate pass in 2.5 s");
      rmSync(cfgOf(root));
      const none = await add(root, {
        version: GOOD(stack),
        gate: async () => ({ ok: true, detail: "" }),
      });
      expect(none.code).not.toBe(0);
      expect(none.err).toContain("no test report");
    });
  }

  const NPM = "package-lock.json";
  const PNPM = "pnpm-lock.yaml";
  const lintOnly = { scripts: { lint: "x" } };
  const refusals: [string, string[], unknown, string][] = [
    ["both lockfiles", [NPM, PNPM], null, `two lockfiles: ${NPM} and ${PNPM}; remove one`],
    ["bun and npm", ["bun.lock", NPM], null, `two lockfiles: bun.lock and ${NPM}; remove one`],
    ["bun and pnpm", ["bun.lock", PNPM], null, `two lockfiles: bun.lock and ${PNPM}; remove one`],
    ["no lockfile", [], null, "no lockfile; run npm install or pnpm install first"],
    [
      "jest",
      [NPM],
      { scripts: { lint: "x", test: "jest --ci" }, devDependencies: { jest: "1" } },
      "test runner not supported yet: jest",
    ],
    ["no test script", [NPM], lintOnly, "test runner not supported yet: none"],
    [
      "no lint script",
      [NPM],
      { scripts: { test: "vitest" }, devDependencies: { vitest: "2" } },
      "no lint script",
    ],
  ];
  for (const [name, locks, pkg, text] of refusals) {
    test(`refuses ${name} with the exact text and writes no file`, async () => {
      const root = repo(locks, pkg);
      const r = await add(root, { version: GOOD("npm"), gate: writesReport(root) });
      expect(r.code).not.toBe(0);
      expect(r.err).toBe(`devd repo add: ${text}\n`);
      expect(existsSync(cfgOf(root))).toBe(false);
    });
  }

  const tools: [string, Stack, Record<string, string | null>, string][] = [
    [
      "node 17",
      "npm",
      { node: "v17.9.0", npm: "10.0.0" },
      "install node 18 or newer: https://nodejs.org/en/download",
    ],
    [
      "node missing",
      "npm",
      { node: null, npm: "10.0.0" },
      "install node 18 or newer: https://nodejs.org/en/download",
    ],
    ["pnpm missing", "pnpm", { node: "v20.0.0", pnpm: null }, "corepack enable pnpm"],
    ["pnpm 7", "pnpm", { node: "v20.0.0", pnpm: "7.0.0" }, "corepack enable pnpm"],
    [
      "npm missing",
      "npm",
      { node: "v20.0.0", npm: null },
      "install node 18 or newer: https://nodejs.org/en/download",
    ],
  ];
  for (const [name, stack, versions, text] of tools) {
    test(`tool check: ${name} prints its line and writes nothing`, async () => {
      const root = repo([LOCK[stack]]);
      const seen: string[] = [];
      const r = await add(root, {
        version: async (cmd) => {
          seen.push(cmd);
          return versions[cmd] ?? null;
        },
        gate: writesReport(root),
      });
      expect(r.code).not.toBe(0);
      expect(r.err).toBe(`devd repo add: ${text}\n`);
      expect(existsSync(cfgOf(root))).toBe(false);
      expect(seen.every((c) => ["node", stack].includes(c))).toBe(true);
    });
  }
});

const CARD = CardId.parse("MOX-1");
const TEST_FILE = "test/math.test.ts";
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

/** Replaces Bun.spawn: vitest calls are recorded and write a report, failed in a base checkout. */
function fakeSpawn(root: string, calls: string[][]) {
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    const [cmd = "", verb, sub, ...rest] = argv;
    const cwd = o.cwd ?? root;
    if (argv.includes("vitest")) {
      calls.push(argv);
      mkdirSync(join(cwd, ".devd"), { recursive: true });
      const failure = cwd === root ? "" : '<failure type="AssertionError" message="x"/>';
      writeFileSync(
        join(cwd, ".devd", "test-report.xml"),
        `<testsuites><testsuite name="${TEST_FILE}"><testcase name="adds">${failure}</testcase></testsuite></testsuites>`,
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

describe("devd verify on a repo add config", () => {
  for (const stack of STACKS) {
    test(`${stack}: runs the targeted command with the declared path and accepts the fix`, async () => {
      const root = repo([LOCK[stack]]);
      const added = await add(root, { version: GOOD(stack), gate: writesReport(root) });
      expect(added.code).toBe(0);
      const home = tempDir("repo-add-node-home-");
      const clock = new FakeClock(1_000);
      const calls: string[][] = [];
      const exec = stack === "npm" ? ["npx"] : ["pnpm", "exec"];
      fakeSpawn(root, calls);
      const store = Store.open(join(home, "devd.db"), clock);
      if (!store.ok) throw new Error(store.error.kind);
      const check = join(home, "check.json");
      writeFileSync(
        check,
        JSON.stringify({
          targeted_tests: [TEST_FILE],
          fix_check: {
            command: [...exec, ...VITEST],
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
      expect(template).toContain("{files}");
      expect(calls[0]).toEqual(expected);
      expect(calls[0]?.at(-1)).toBe(TEST_FILE);
      expect(store.value.getVerification(CARD, BASE, TREE, "static")?.passed).toBe(true);
      store.value.close();
    });
  }
});
