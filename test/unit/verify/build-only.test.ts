import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { buildPrompt } from "../../../src/gates/review/prompt.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("MOX-1");
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const BASE = "b".repeat(40);
const STEPS = ["stub-lint", "stub-build", "stub-test", "stub-proof", "stub-targeted"];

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
    case "cat-file":
      return "blob";
    default:
      return "";
  }
}

type Setup = {
  lint?: number;
  build?: number;
  timeoutMs?: number;
  withTests?: boolean;
  withCheck?: boolean;
};

/** Bun.spawn stub: git answers, and each repo command logs its name and exits as set. */
function fakeSpawn(root: string, steps: string[], setup: Setup, clock: FakeClock) {
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const [cmd = "", ...args] = argv;
    if (STEPS.includes(cmd)) steps.push(cmd);
    const out = cmd === "git" ? gitAnswer(args, root) : "";
    const code =
      cmd === "stub-lint" ? (setup.lint ?? 0) : cmd === "stub-build" ? (setup.build ?? 0) : 0;
    return {
      pid: 2_147_483_646,
      stdout: stream(out),
      stderr: stream(""),
      exited: new Promise<number>((resolve) => {
        // The build hangs until the fake clock passes its timeout; then run() reaps it.
        if (cmd === "stub-build" && setup.timeoutMs !== undefined) {
          queueMicrotask(() => {
            clock.advance(setup.timeoutMs ?? 0);
            resolve(143);
          });
          return;
        }
        resolve(code);
      }),
      exitCode: code,
      signalCode: null,
      kill: () => {},
    };
  });
}

async function run(setup: Setup, stage: "static" | "full" = "static") {
  const root = tempDir("build-only-");
  const home = tempDir("build-only-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      build_only: ["stub-build"],
      ...(setup.withTests === true ? { test: ["stub-test"], test_report: ".devd/junit.xml" } : {}),
      ...(setup.timeoutMs === undefined ? {} : { command_timeout_ms: setup.timeoutMs }),
    }),
  );
  const check = join(home, "check.json");
  writeFileSync(
    check,
    JSON.stringify({
      fix_check: {
        command: ["stub-proof"],
        test_files: ["test/a.test.ts"],
      },
      targeted_tests: ["test/a.test.ts"],
    }),
  );
  const steps: string[] = [];
  const clock = new FakeClock(1_000);
  fakeSpawn(root, steps, setup, clock);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  expect(verifyCard).toBeDefined();
  try {
    const outcome = await verifyCard(
      {
        card: CARD,
        cwd: root,
        ...(setup.withCheck === true ? { checkPath: check } : {}),
        ...(stage === "full" ? { stage } : {}),
      },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: store.value,
        lockDir: join(home, "locks"),
        notice: () => {},
      },
    );
    const stored = store.value.getVerification(CARD, BASE, TREE, "static");
    const note = storedVerifyResults(store.value).find(CARD, BASE, TREE);
    return { outcome, steps, stored, note };
  } finally {
    store.value.close();
  }
}

for (const withTests of [false, true]) {
  test(`build_only ${withTests ? "with" : "without"} test config: lint, then build, no tests; class build_only`, async () => {
    const r = await run({ withTests });
    expect(r.steps.filter((s) => STEPS.includes(s))).toEqual(["stub-lint", "stub-build"]);
    expect(r.outcome.error).toBeNull();
    expect(r.outcome.result?.passed).toBe(true);
    expect(r.outcome.result?.class).toBe("build_only");
    expect(r.outcome.result?.fix_check).toBeNull();
    expect(r.stored?.passed).toBe(true);
    expect(JSON.stringify(r.stored?.result)).not.toContain("junit");
  });
}

test("a declared fix check is ignored: no proof or targeted run, class build_only", async () => {
  const r = await run({ withCheck: true });
  expect(r.steps).not.toContain("stub-proof");
  expect(r.steps).not.toContain("stub-targeted");
  expect(r.steps.filter((s) => STEPS.includes(s))).toEqual(["stub-lint", "stub-build"]);
  expect(r.outcome.result?.class).toBe("build_only");
  expect(r.outcome.result?.fix_check).toBeNull();
});

test("stage 2 of a build-only repo runs no test command", async () => {
  const r = await run({ withTests: true }, "full");
  expect(r.steps).not.toContain("stub-test");
});

test("a build exit non-zero gives a failing record", async () => {
  const r = await run({ build: 2 });
  expect(r.steps.filter((s) => STEPS.includes(s))).toEqual(["stub-lint", "stub-build"]);
  expect(r.outcome.result?.passed).toBe(false);
  expect(r.stored?.passed).toBe(false);
});

test("a lint failure gives a failing record and no build", async () => {
  const r = await run({ lint: 1 });
  expect(r.steps.filter((s) => STEPS.includes(s))).toEqual(["stub-lint"]);
  expect(r.outcome.result?.passed).toBe(false);
  expect(r.stored?.passed).toBe(false);
});

test("a build over command_timeout_ms gives a failing record", async () => {
  const r = await run({ timeoutMs: 50 });
  expect(r.outcome.result?.passed).toBe(false);
  expect(r.outcome.result?.detail).toContain("timed out");
  expect(r.stored?.passed).toBe(false);
});

test("the review prompt for a build_only record names the class and no test evidence", async () => {
  const r = await run({});
  expect(r.note).toEqual({ class: "build_only", passed: true });
  const prompt = buildPrompt({
    card: { id: "A-1", title: "t", description: "d" },
    change: {
      baseCommit: BASE,
      headCommit: HEAD,
      headTree: TREE,
      diff: "+x\n",
      files: [],
      omitted: [],
    },
    verify: r.note,
    round: 1,
    checkingFixes: false,
    criteria: [],
    decided: [],
    prior: [],
  });
  expect(prompt).toContain("Verification class: build_only");
  expect(prompt).not.toContain("test report");
  expect(prompt).not.toContain("tests passed");
});
