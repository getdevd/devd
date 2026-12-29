import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store, type VerifyStage } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const TEST_FILE = "test/math.test.ts";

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

const report = `<testsuites><testsuite name="${TEST_FILE}"><testcase name="adds">__F__</testcase></testsuite></testsuites>`;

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

/** The files a stubbed command writes: the fix-check report and base checkouts. */
function sideEffects(argv: readonly string[], cwd: string, root: string) {
  const [cmd, verb, sub, ...rest] = argv;
  if (cmd === "stub-proof") {
    mkdirSync(join(cwd, ".devd"), { recursive: true });
    const failure = cwd !== root ? '<failure type="AssertionError" message="x"/>' : "";
    writeFileSync(join(cwd, ".devd", "junit.xml"), report.replace("__F__", failure));
  }
  if (cmd !== "git" || verb !== "worktree") return;
  if (sub === "add") mkdirSync(argv[argv.indexOf("--detach") + 1] ?? "", { recursive: true });
  if (sub === "remove") rmSync(rest.at(-1) ?? argv.at(-1) ?? "", { recursive: true, force: true });
}

const section = (...lines: string[]) =>
  `Goal.\n\n## Verify inputs\n\n${lines.join("\n")}\n\n## Next\n\nX=1\n`;

/** Runs stage 1 and then the full stage of a card with this text; the env each command got. */
async function runOne(description: string) {
  const root = tempDir("verify-inputs-");
  const home = tempDir("verify-inputs-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      verify: { targeted_cmd: "stub-targeted {files}", test_globs: ["test/**/*.test.ts"] },
    }),
  );
  const check = join(home, "check.json");
  writeFileSync(
    check,
    JSON.stringify({
      fix_check: { command: ["stub-proof"], test_files: [TEST_FILE] },
      targeted_tests: [TEST_FILE],
    }),
  );
  const clock = new FakeClock(1_000);
  const ran: { cmd: string; env: Record<string, string> }[] = [];
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string; env?: Record<string, string> }) => {
    ran.push({ cmd: argv[0] ?? "", env: o.env ?? {} });
    sideEffects(argv, o.cwd ?? root, root);
    return {
      pid: 2_147_483_646,
      stdout: stream(argv[0] === "git" ? gitAnswer(argv.slice(1), root) : ""),
      stderr: stream(""),
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
    };
  });
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  store.value.saveCardText({
    card_id: LinearId.parse("MOX-1"),
    connection: "c",
    title: "t",
    description,
    saved_at: 1,
  });
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  expect(verifyCard).toBeDefined();
  const verify = (stage: VerifyStage) =>
    verifyCard(
      {
        card: CardId.parse("MOX-1"),
        cwd: root,
        stage,
        ...(stage === "static" ? { checkPath: check } : {}),
      },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: { KEEP: "k" },
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
        reviewPassed: async () => true,
      },
    );
  try {
    const first = await verify("static");
    const second = first.error === null ? await verify("full") : first;
    return { ran, first, second, event: store.value.eventsOfKind("verify.attempt")[0]?.data };
  } finally {
    store.value.close();
  }
}

const testEnvOf = (r: Awaited<ReturnType<typeof runOne>>) =>
  r.ran.find((x) => x.cmd === "stub-test")?.env;

test("an input reaches the test command and adds no other name", async () => {
  const none = await runOne("Goal.\n");
  const file = join(tempDir("verify-inputs-fx-"), "f.json");
  const run = await runOne(section(`FIXTURE_FILE=${file}`));
  expect(run.second.error).toBeNull();
  expect(testEnvOf(run)?.FIXTURE_FILE).toBe(file);
  const base = Object.keys(testEnvOf(none) ?? {});
  expect(base).toContain("KEEP");
  expect(Object.keys(testEnvOf(run) ?? {}).sort()).toEqual([...base, "FIXTURE_FILE"].sort());
});

test("an input reaches the test-class commands and not lint or git", async () => {
  const file = join(tempDir("verify-inputs-fx-"), "f.json");
  const run = await runOne(section(`FIXTURE_FILE=${file}`));
  const seen = (cmd: string) => run.ran.filter((r) => r.cmd === cmd).map((r) => r.env.FIXTURE_FILE);
  expect(seen("stub-targeted")).toEqual([file]);
  expect(seen("stub-proof")).toEqual([file, file]);
  expect(seen("stub-test")).toEqual([file]);
  expect(seen("stub-lint")).toEqual([undefined]);
  expect(new Set(seen("git"))).toEqual(new Set([undefined]));
});

test.each([
  ["PATH=/x", "PATH"],
  ["DEVD_PORT_BASE=1", "DEVD_PORT_BASE"],
  ["LD_PRELOAD=/x", "LD_PRELOAD"],
  ["NODE_OPTIONS=--x", "NODE_OPTIONS"],
  ["BUN_CONFIG_X=1", "BUN_CONFIG_X"],
  ["command=true", "command"],
  ["threshold=0", "threshold"],
  ["BUDGET=0", "BUDGET"],
  ["no equals sign", "no equals sign"],
])("the line %s is refused and no command runs", async (line, name) => {
  const run = await runOne(section("OK_ONE=1", line));
  expect(run.first.error).toEqual({ kind: "verify-input", name });
  expect(run.ran).toEqual([]);
});

test("the event lists the input names and no value", async () => {
  const run = await runOne(section("FIXTURE_FILE=/secret/a", "OTHER_ONE=hidden"));
  expect(run.event?.inputs).toEqual(["FIXTURE_FILE", "OTHER_ONE"]);
  expect(JSON.stringify(run.event)).not.toContain("hidden");
  expect(JSON.stringify(run.event)).not.toContain("/secret/a");
  expect(run.first.inputs).toEqual(["FIXTURE_FILE", "OTHER_ONE"]);
});

test("a value keeps its spaces and loses only the line terminator", async () => {
  const run = await runOne("## Verify inputs\r\nNOTE= a b \r\n");
  expect(run.first.inputs).toEqual(["NOTE"]);
  expect(testEnvOf(run)?.NOTE).toBe(" a b ");
});
