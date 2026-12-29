import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store, type VerifyStage } from "../../../src/core/store.ts";
import { describeVerifyError, verifyCard } from "../../../src/verify/verify.ts";

import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("MOX-1");
const TEST_FILE = "test/math.test.ts";
const REPORT = ".devd/junit.xml";
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const BASE = "b".repeat(40);
const COMMANDS = {
  lint: "stub-lint",
  test: "stub-test",
  proof: "stub-proof",
  targeted: "stub-targeted",
  e2e: "stub-e2e",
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

type Step = "lint" | "test" | "proof" | "targeted" | "e2e";
const STEPS: readonly Step[] = ["lint", "test", "proof", "targeted", "e2e"];
type Rig = {
  /** The steps that exit 1. */
  fail?: Step[];
  /** The step to hold open until `release` is called. */
  hold?: Step;
  e2e?: boolean;
  /** Whether the ledger holds a PASS review. */
  /** `unknown`: HQ did not say whether a PASS review exists. */
  reviewed?: boolean | { unknown: string };
  /** The card key of a card of several repos; unset: a card of one repo. */
  cardKey?: (root: string) => CardKeyRead;
};
type CardKeyRead = Awaited<ReturnType<NonNullable<Parameters<typeof verifyCard>[1]["cardKey"]>>>;

const report = `<testsuites><testsuite name="${TEST_FILE}"><testcase name="adds two numbers">__F__</testcase></testsuite></testsuites>`;

/** The git answers verify needs, by the first git argument. */
function gitAnswer(args: readonly string[], root: string, tree: string): string {
  switch (args[0]) {
    case "rev-parse":
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("--git-common-dir")) return join(root, ".git");
      if (args.includes("--quiet")) return "";
      if (args.includes("HEAD^{tree}")) return args.includes("HEAD") ? `${HEAD}\n${tree}` : tree;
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

/** The files a stubbed command writes or removes: the fix-check report and base checkouts. */
function sideEffects(argv: readonly string[], step: Step | undefined, cwd: string, root: string) {
  const [cmd, verb, sub, ...rest] = argv;
  if (step === "proof") {
    mkdirSync(join(cwd, ".devd"), { recursive: true });
    const failure = cwd !== root ? '<failure type="AssertionError" message="x"/>' : "";
    writeFileSync(join(cwd, ".devd", "junit.xml"), report.replace("__F__", failure));
  }
  if (cmd !== "git" || verb !== "worktree") return;
  if (sub === "add") mkdirSync(argv[argv.indexOf("--detach") + 1] ?? "", { recursive: true });
  if (sub === "remove") rmSync(rest.at(-1) ?? argv.at(-1) ?? "", { recursive: true, force: true });
}

function rig(opts: Rig = {}) {
  const root = tempDir("two-stage-");
  const home = tempDir("two-stage-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  const clock = new FakeClock(1_000);
  const steps: string[] = [];
  let reviewed = opts.reviewed === undefined ? true : opts.reviewed;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fail = new Set<Step>(opts.fail ?? []);
  /** What a step prints. A step not listed prints nothing. */
  const prints = new Map<Step, { stdout?: string; stderr?: string }>();
  let hold: Step | undefined = opts.hold;
  let tree = TREE;
  let reach = () => {};
  /** Resolves when the held step has started. */
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  /** Resolves with the first gate wait notice. */
  let waitSeen = () => {};
  const waiting = new Promise<void>((resolve) => {
    waitSeen = resolve;
  });
  const writeConfig = (e2e: boolean) =>
    writeFileSync(
      join(root, ".devd", "config.json"),
      JSON.stringify({
        lint: [COMMANDS.lint],
        test: [COMMANDS.test],
        test_report: REPORT,
        verify: {
          targeted_cmd: `${COMMANDS.targeted} {files}`,
          test_globs: ["test/**/*.test.ts"],
          ...(e2e ? { e2e_cmd: COMMANDS.e2e } : {}),
          cause_after_any_test_failure: false,
        },
      }),
    );
  writeConfig(opts.e2e ?? false);
  const calls: string[][] = [];
  /** The text a command prints: git answers, a step prints what `printOn` set. */
  const textOf = (cmd: string, args: readonly string[], step: Step | undefined) => {
    if (cmd === "git") return { stdout: gitAnswer(args, root, tree), stderr: "" };
    const printed = step === undefined ? undefined : prints.get(step);
    return { stdout: printed?.stdout ?? "", stderr: printed?.stderr ?? "" };
  };
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    const [cmd = "", ...args] = argv;
    const step = STEPS.find((k) => COMMANDS[k] === cmd);
    if (step !== undefined) {
      steps.push(step);
      calls.push(argv);
    }
    sideEffects(argv, step, o.cwd ?? root, root);
    const code = step !== undefined && fail.has(step) ? 1 : 0;
    const text = textOf(cmd, args, step);
    const holding = step !== undefined && step === hold;
    if (holding) reach();
    let done = !holding;
    const exited = holding
      ? held.then(() => {
          done = true;
          return code;
        })
      : Promise.resolve(code);
    return {
      pid: 2_147_483_646,
      stdout: stream(text.stdout),
      stderr: stream(text.stderr),
      exited,
      get exitCode() {
        return done ? code : null;
      },
      signalCode: null,
    };
  });
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const check = join(home, "check.json");
  const write = (body: unknown) => writeFileSync(check, JSON.stringify(body));
  write({
    fix_check: { command: [COMMANDS.proof], test_files: [TEST_FILE] },
    targeted_tests: [TEST_FILE],
  });
  /** `fresh`: a run that must not reuse a stored full PASS of the tree. */
  const verify = (stage: VerifyStage, fresh = false) =>
    verifyCard(
      { card: CARD, cwd: root, stage, ...(stage === "static" ? { checkPath: check } : {}) },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: store.value,
        lockDir: join(home, "locks"),
        notice: waitSeen,
        reviewPassed: async () => reviewed,
        ...(fresh ? { snapshot: { source: root, gateId: "g", requireFreshFull: true } } : {}),
        ...(opts.cardKey === undefined
          ? {}
          : { cardKey: async () => opts.cardKey?.(root) ?? ok(null) }),
      },
    );
  const row = (stage: VerifyStage, base = BASE, tree = TREE, repoKey = "") =>
    store.value.getVerification(CARD, base, tree, stage, repoKey);
  return {
    steps,
    calls,
    verify,
    row,
    write,
    writeConfig,
    release,
    setTree: (t: string) => {
      tree = t;
    },
    clock,
    reached,
    waiting,
    root,
    printOn: (name: Step, out: { stdout?: string; stderr?: string }) => {
      prints.set(name, out);
    },
    failOn: (...names: Step[]) => {
      fail.clear();
      for (const n of names) fail.add(n);
    },
    holdStep: (n: Step | undefined) => {
      hold = n;
    },
    store: store.value,
    setReviewed: (v: boolean) => {
      reviewed = v;
    },
    close: () => store.value.close(),
  };
}

const hasStep = (steps: readonly string[], n: string) => steps.includes(n);

describe("stage 1", () => {
  test("runs lint, then the targeted command with the listed paths, then the fix check, never the full tests", async () => {
    const r = rig();
    const out = await r.verify("static");
    expect(out.error).toBeNull();
    expect(r.steps).toEqual(["lint", "targeted", "proof", "proof"]);
    expect(r.calls.find((c) => c[0] === COMMANDS.targeted)).toEqual([COMMANDS.targeted, TEST_FILE]);
    expect(r.row("static")?.passed).toBe(true);
    expect(r.row("full")).toBeNull();
    expect(out.missing).toEqual(["devd verify --full"]);
    r.close();
  });

  test("a no_behaviour check skips the targeted step and needs no targeted_cmd", async () => {
    const r = rig();
    writeFileSync(
      join(r.root, ".devd", "config.json"),
      JSON.stringify({ lint: [COMMANDS.lint], test: [COMMANDS.test], test_report: REPORT }),
    );
    r.write({ no_behaviour: "a docs change" });
    const out = await r.verify("static");
    expect(out.error).toBeNull();
    expect(r.steps).toEqual(["lint"]);
    expect(r.row("static")?.passed).toBe(true);
    r.close();
  });

  test("a targeted list error runs neither the targeted command nor the fix check, and stores no PASS", async () => {
    const r = rig();
    r.write({
      fix_check: { command: [COMMANDS.proof], test_files: [TEST_FILE] },
    });
    const out = await r.verify("static");
    expect(out.error?.kind).toBe("targeted-invalid");
    expect(r.steps).toEqual(["lint"]);
    expect(r.row("static")?.passed).not.toBe(true);
    r.close();
  });

  test("a failing lint stops the later steps and stores no PASS", async () => {
    const r = rig({ fail: ["lint"] });
    const out = await r.verify("static");
    expect(out.error?.kind).toBe("lint-failed");
    expect(r.steps).toEqual(["lint"]);
    expect(r.row("static")?.passed).not.toBe(true);
    r.close();
  });

  test("a failing targeted command stops the fix check and stores no PASS", async () => {
    const r = rig({ fail: ["targeted"] });
    const out = await r.verify("static");
    expect(out.error?.kind).toBe("targeted-failed");
    expect(r.steps).toEqual(["lint", "targeted"]);
    expect(r.row("static")?.passed).not.toBe(true);
    r.close();
  });
});

const FINAL = "FINAL-LINE-OF-THE-RUN";
/** More than the 1 MiB capture cap, then one last line. */
const LONG = `${"filler line of the run\n".repeat(60_000)}${FINAL}\n`;

/** The command output an error carries, or "" when it carries none. */
const outputOf = (e: object | null) => (e !== null && "output" in e ? String(e.output) : "");

describe("a failed command with output over the capture cap keeps its last line", () => {
  test("the long output is over the cap", () => {
    expect(new TextEncoder().encode(LONG).byteLength).toBeGreaterThan(1024 * 1024);
  });

  test("lint, stdout", async () => {
    const r = rig({ fail: ["lint"] });
    r.printOn("lint", { stdout: LONG });
    const out = await r.verify("static");
    expect(out.error?.kind).toBe("lint-failed");
    expect(outputOf(out.error)).toContain(FINAL);
    r.close();
  });

  const failedTest = async (printed: { stdout?: string; stderr?: string }) => {
    const r = rig();
    expect((await r.verify("static")).error).toBeNull();
    r.failOn("test");
    r.printOn("test", printed);
    const out = await r.verify("full");
    r.close();
    expect(out.error?.kind).toBe("tests-failed");
    return outputOf(out.error);
  };

  test("the test command, stdout", async () => {
    expect(await failedTest({ stdout: LONG })).toContain(FINAL);
  });

  test("the test command, stderr", async () => {
    expect(await failedTest({ stderr: LONG })).toContain(FINAL);
  });

  test("a failed test named before the long output is still named", async () => {
    const output = await failedTest({ stderr: `(fail) an early test\n${LONG}` });
    expect(output).toContain("(fail) an early test");
    expect(output).toContain(FINAL);
  });
});

describe("stage 2", () => {
  test("refuses with no-static-pass when stage 1 has no PASS", async () => {
    const r = rig();
    const out = await r.verify("full");
    expect(out.error?.kind).toBe("no-static-pass");
    expect(r.steps).toEqual([]);
    r.close();
  });

  test("refuses with no-review-pass when stage 1 passed and no review did", async () => {
    const r = rig({ reviewed: false });
    expect((await r.verify("static")).error).toBeNull();
    const before = r.steps.length;
    const out = await r.verify("full");
    expect(out.error?.kind).toBe("no-review-pass");
    expect(r.steps).toHaveLength(before);
    expect(r.row("full")).toBeNull();
    r.close();
  });

  test("HQ that does not answer about the review is hq-failed, not no-review-pass", async () => {
    const r = rig({ reviewed: { unknown: "LEDGER-ERROR-TEXT" } });
    expect((await r.verify("static")).error).toBeNull();
    const before = r.steps.length;
    const out = await r.verify("full");
    expect(out.error?.kind).toBe("hq-failed");
    const text = describeVerifyError(out.error ?? { kind: "no-check" });
    expect(text).toContain("LEDGER-ERROR-TEXT");
    expect(text).not.toContain("no PASS");
    expect(r.steps).toHaveLength(before);
    expect(r.row("full")).toBeNull();
    r.close();
  });

  test("a static PASS of another tree does not satisfy it", async () => {
    const r = rig();
    expect((await r.verify("static")).error).toBeNull();
    r.steps.length = 0;
    r.setTree("d".repeat(40));
    const out = await r.verify("full");
    expect(out.error?.kind).toBe("no-static-pass");
    expect(r.steps).toEqual([]);
    r.close();
  });

  test("runs the full test command, then the e2e command when set", async () => {
    const r = rig({ e2e: true });
    expect((await r.verify("static")).error).toBeNull();
    r.steps.length = 0;
    const out = await r.verify("full");
    expect(out.error).toBeNull();
    expect(r.steps).toEqual(["test", "e2e"]);
    expect(r.row("full")?.passed).toBe(true);
    expect(out.missing).toEqual([]);
    r.close();
  });

  test("runs only the full test command when no e2e command is set", async () => {
    const r = rig();
    expect((await r.verify("static")).error).toBeNull();
    r.steps.length = 0;
    expect((await r.verify("full")).error).toBeNull();
    expect(r.steps).toEqual(["test"]);
    r.close();
  });

  test("a failing full test command skips e2e", async () => {
    const r = rig({ e2e: true });
    expect((await r.verify("static")).error).toBeNull();
    r.steps.length = 0;
    r.failOn("test");
    const out = await r.verify("full");
    expect(out.error?.kind).toBe("tests-failed");
    expect(r.steps).toEqual(["test"]);
    expect(r.row("full")?.passed).toBe(false);
    r.close();
  });

  test("a failing e2e command, or a failing test run, replaces an earlier full PASS for the key", async () => {
    const r = rig({ e2e: true });
    expect((await r.verify("static")).error).toBeNull();
    expect((await r.verify("full")).error).toBeNull();
    expect(r.row("full")?.passed).toBe(true);
    r.failOn("e2e");
    expect((await r.verify("full", true)).error?.kind).toBe("e2e-failed");
    expect(r.row("full")?.passed).toBe(false);
    r.failOn();
    expect((await r.verify("full", true)).error).toBeNull();
    expect(r.row("full")?.passed).toBe(true);
    r.failOn("test");
    expect((await r.verify("full", true)).error?.kind).toBe("tests-failed");
    expect(r.row("full")?.passed).toBe(false);
    // Stage 1 is untouched by a stage 2 failure.
    expect(r.row("static")?.passed).toBe(true);
    r.close();
  });

  test("a full PASS is stored for its own base and tree only", async () => {
    const r = rig();
    expect((await r.verify("static")).error).toBeNull();
    expect((await r.verify("full")).error).toBeNull();
    expect(r.row("full", "e".repeat(40), TREE)).toBeNull();
    expect(r.row("full", BASE, "d".repeat(40))).toBeNull();
    r.close();
  });

  test("does not start a command while a stage 1 run holds the gate", async () => {
    const r = rig();
    expect((await r.verify("static")).error).toBeNull();
    r.steps.length = 0;
    r.holdStep("lint");
    const first = r.verify("static");
    let second: ReturnType<typeof r.verify> | undefined;
    try {
      await r.reached;
      second = r.verify("full");
      // The second call reports that it waits for the gate; no command of it has started.
      await r.waiting;
      expect(hasStep(r.steps, "test")).toBe(false);
    } finally {
      r.holdStep(undefined);
      r.release();
    }
    // The gate wait polls on the fake clock: move it, a bounded number of times, until both end.
    let ended = 0;
    const runs = [first, second ?? first];
    for (const run of runs)
      void run.then(
        () => ended++,
        () => ended++,
      );
    for (let i = 0; i < 400 && ended < runs.length; i++) {
      r.clock.advance(250);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const [one, two] = await Promise.all(runs);
    expect(one?.error).toBeNull();
    expect(two?.error).toBeNull();
    expect(r.steps.indexOf("test")).toBeGreaterThan(r.steps.lastIndexOf("proof"));
    r.close();
  });

  test("a queued stage 2 reads stage 1 again once it holds the gate", async () => {
    const r = rig();
    expect((await r.verify("static")).error).toBeNull();
    r.steps.length = 0;
    r.holdStep("lint");
    r.failOn("lint");
    const first = r.verify("static");
    let second: ReturnType<typeof r.verify> | undefined;
    try {
      await r.reached;
      second = r.verify("full");
      await r.waiting;
    } finally {
      r.holdStep(undefined);
      r.release();
    }
    let ended = 0;
    const runs = [first, second ?? first];
    for (const run of runs)
      void run.then(
        () => ended++,
        () => ended++,
      );
    for (let i = 0; i < 400 && ended < runs.length; i++) {
      r.clock.advance(250);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const [one, two] = await Promise.all(runs);
    // The earlier PASS was replaced by the failing lint: the queued run starts no command.
    expect(one?.error?.kind).toBe("lint-failed");
    expect(two?.error?.kind).toBe("no-static-pass");
    expect(hasStep(r.steps, "test")).toBe(false);
    r.close();
  });
});

describe("a card of two repos, repo b landed", () => {
  const OTHER_BASE = "e".repeat(40);
  const OTHER_TREE = "f".repeat(40);
  /** Repo a is the worktree under test; repo b is a peer that is `landed` or not. */
  const twoRepos = (landed: boolean) => (root: string) =>
    ok({
      baseCommit: "1".repeat(40),
      headTree: "2".repeat(40),
      parts: [
        { key: "a", repo: root, baseCommit: BASE, headTree: TREE, landed: false },
        { key: "b", repo: `${root}-b`, baseCommit: OTHER_BASE, headTree: OTHER_TREE, landed },
      ],
    });

  test("full verify of a does not ask a stage 1 PASS of the landed peer", async () => {
    const r = rig({ cardKey: twoRepos(true) });
    expect((await r.verify("static")).error).toBeNull();
    expect(r.row("static", BASE, TREE, "a")?.passed).toBe(true);
    expect(r.store.getVerification(CARD, OTHER_BASE, OTHER_TREE, "static", "b")).toBeNull();
    expect((await r.verify("full")).error).toBeNull();
    r.close();
  });

  test("a peer that has not landed still needs its stage 1 PASS", async () => {
    const r = rig({ cardKey: twoRepos(false) });
    expect((await r.verify("static")).error).toBeNull();
    const out = await r.verify("full");
    expect(out.error).toMatchObject({ kind: "no-static-pass", repo: "b" });
    r.close();
  });
});
