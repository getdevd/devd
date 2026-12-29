import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { type Ctx, fixVerdict } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PROOF = "stub-proof";
const NEW_TEST = "test/new.test.ts";
const KEYS = { base: "b".repeat(40), head: "a".repeat(40), tree: "c".repeat(40) };
const REPORT = `<testsuites><testsuite name="n"><testcase name="a"><failure type="AssertionError" message="x"/></testcase></testsuite></testsuites>`;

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

function effects(argv: readonly string[], cwd: string, root: string) {
  if (argv[0] === PROOF) {
    mkdirSync(join(cwd, ".devd"), { recursive: true });
    writeFileSync(join(cwd, ".devd", "junit.xml"), cwd === root ? "<testsuites/>" : REPORT);
  }
  if (argv.includes("add"))
    mkdirSync(argv[argv.indexOf("--detach") + 1] ?? "", { recursive: true });
}

function output(argv: readonly string[], root: string): string {
  if (argv.includes("cat-file")) return "blob";
  return argv.includes("--git-common-dir") ? join(root, ".git") : "";
}

function child(out: string, code: number) {
  return {
    pid: 2_147_483_646,
    stdout: stream(out),
    stderr: stream(""),
    exited: Promise.resolve(code),
    exitCode: code,
    signalCode: null,
    kill: () => {},
  };
}

type Call = { argv: string[]; cwd: string; env: Record<string, string> };

/** Runs a fix check with the relay's two variables set, and records every command started. */
async function record() {
  const home = tempDir("git-binding-home-");
  const root = tempDir("git-binding-root-");
  const clock = new FakeClock(1_700_000_000_000);
  const calls: Call[] = [];
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string; env?: Record<string, string> }) => {
    const cwd = o.cwd ?? root;
    calls.push({ argv, cwd, env: { ...o.env } });
    effects(argv, cwd, root);
    return child(output(argv, root), argv[0] === PROOF && cwd !== root ? 1 : 0);
  });
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const ctx: Ctx = {
    deps: {
      clock,
      logger: new MemoryLogger(clock),
      env: { HOME: home, GIT_DIR: "/session/private.git", GIT_WORK_TREE: "/session/worktree" },
      store: store.value,
      lockDir: root,
      notice: () => {},
    },
    root,
    card: "MOX-9",
    config: RepoConfig.parse({ lint: ["true"], test: ["true"], test_report: ".devd/junit.xml" }),
  };
  await fixVerdict(ctx, KEYS, { command: [PROOF], test_files: [NEW_TEST] });
  return { calls, root };
}

const bound = (c: Call) => "GIT_DIR" in c.env || "GIT_WORK_TREE" in c.env;

test("the base checkout gets the new test file with neither git variable, before the base fix check", async () => {
  const { calls, root } = await record();
  const copy = calls.findIndex((c) => c.argv.includes("checkout") && c.argv.includes(NEW_TEST));
  const base = calls.findIndex((c) => c.argv[0] === PROOF && c.cwd !== root);
  expect(copy).toBeGreaterThanOrEqual(0);
  expect(base).toBeGreaterThan(copy);
  expect(calls[copy]?.argv).toContain(KEYS.head);
  expect(calls[copy]?.cwd).not.toBe(root);
  expect(calls[copy]?.cwd).toBe(calls[base]?.cwd);
  expect(calls[copy] && bound(calls[copy])).toBe(false);
  expect(calls[base] && bound(calls[base])).toBe(false);
});

test("the fix check on the head gets neither variable and a git command in the worktree keeps both", async () => {
  const { calls, root } = await record();
  const head = calls.find((c) => c.argv[0] === PROOF && c.cwd === root);
  expect(head && bound(head)).toBe(false);
  const inRoot = calls.find((c) => c.argv[0] === "git" && c.cwd === root);
  expect(inRoot?.env.GIT_DIR).toBe("/session/private.git");
  expect(inRoot?.env.GIT_WORK_TREE).toBe("/session/worktree");
});
