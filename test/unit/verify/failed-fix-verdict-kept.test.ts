import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { type Ctx, describeVerifyError, fixVerdict } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PROOF = "stub-proof";
const KEYS = { base: "b".repeat(40), head: "a".repeat(40), tree: "c".repeat(40) };
const LONG = `FIRST-LINE-MARK\n${"noise line of a build log\n".repeat(200)}`;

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

const report = (body: string) =>
  `<testsuites><testsuite name="t.test.ts"><testcase name="a">${body}</testcase></testsuite></testsuites>`;
const ASSERT = '<failure type="AssertionError" message="expect(received).toBe(expected)"/>';
const CRASH = '<error message="boom"/>';

type Sides = { base: string; head: string; code: number };

/** The files a stubbed command writes or removes: the report of its side and base checkouts. */
function sideEffects(argv: readonly string[], cwd: string, root: string, xml: Sides) {
  if (argv[0] === PROOF) {
    mkdirSync(join(cwd, ".devd"), { recursive: true });
    writeFileSync(join(cwd, ".devd", "junit.xml"), cwd === root ? xml.head : xml.base);
  }
  if (argv[0] !== "git") return;
  if (argv.includes("add"))
    mkdirSync(argv[argv.indexOf("--detach") + 1] ?? "", { recursive: true });
  if (argv.includes("remove")) rmSync(argv.at(-1) ?? "", { recursive: true, force: true });
}

function printed(argv: readonly string[], root: string): string {
  if (argv[0] === PROOF) return LONG;
  if (argv.includes("--git-common-dir")) return join(root, ".git");
  return argv.includes("cat-file") ? "blob" : "";
}

/** A verdict where the fix command prints LONG and exits `code`, with one report per side. */
async function verdict(xml: Sides) {
  const home = tempDir("fix-verdict-home-");
  const root = tempDir("fix-verdict-root-");
  const clock = new FakeClock(1_700_000_000_000);
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    sideEffects(argv, o.cwd ?? root, root, xml);
    const code = argv[0] === PROOF ? xml.code : 0;
    return {
      pid: 2_147_483_646,
      stdout: stream(printed(argv, root)),
      stderr: stream(""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
      kill: () => {},
    };
  });
  const store = Store.open(join(root, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const ctx: Ctx = {
    deps: {
      clock,
      logger: new MemoryLogger(clock),
      env: { HOME: home },
      store: store.value,
      lockDir: root,
      notice: () => {},
    },
    root,
    card: "MOX-9",
    config: RepoConfig.parse({ lint: ["true"], test: ["true"], test_report: ".devd/junit.xml" }),
  };
  const command: [string, ...string[]] = [PROOF];
  const fix = { command, test_files: ["t.test.ts"] };
  return { v: await fixVerdict(ctx, KEYS, fix), saved: join(home, ".devd", "tmp", "push-output") };
}

function keptPath(text: string): string {
  return /all output: (\S+)/.exec(text)?.[1] ?? "";
}

test("a base run with an unrelated failure keeps all its output and names the file", async () => {
  const { v, saved } = await verdict({ base: report(CRASH), head: report(""), code: 1 });
  const text = v.error ? describeVerifyError(v.error) : "";
  const path = keptPath(text);
  expect(text).toContain("unrelated failures");
  expect(existsSync(path)).toBe(true);
  expect(path.startsWith(saved)).toBe(true);
  expect(readFileSync(path, "utf8")).toContain("FIRST-LINE-MARK");
});

test("a HEAD run that still fails a proving test keeps all its output and names the file", async () => {
  const { v } = await verdict({ base: report(ASSERT), head: report(ASSERT), code: 1 });
  const text = v.error ? describeVerifyError(v.error) : "";
  expect(text).toContain("do not pass on HEAD");
  const path = keptPath(text);
  expect(existsSync(path)).toBe(true);
  expect(readFileSync(path, "utf8")).toContain("FIRST-LINE-MARK");
});

test("a passed fix check leaves its live output files for the cleanup", async () => {
  const { v, saved } = await verdict({ base: report(ASSERT), head: report(""), code: 0 });
  expect(v.error).toBeNull();
  expect(existsSync(saved)).toBe(true);
});
