import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store, type VerifyStage } from "../../../src/core/store.ts";
import type { CarryFacts } from "../../../src/verify/carry.ts";
import { VERIFY_RESULT_FILE } from "../../../src/verify/carry.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The code under test is loaded inside each test, so a base without it fails by assertion.
const lib = await import("../../../src/verify/carry.ts").catch(() => null);

const CARD = CardId.parse("MOX-1");
const HEAD_A = "a".repeat(40);
const HEAD_B = "d".repeat(40);
const BASE_1 = "b".repeat(40);
const BASE_2 = "e".repeat(40);
const TREE_A = "c".repeat(40);
const TREE_B = "f".repeat(40);
const REPORT = ".devd/junit.xml";

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const GOOD: CarryFacts = {
  carriedFrom: HEAD_A,
  samePatch: true,
  overlap: false,
  testsPassedAtSource: true,
  reviewPassedAtSource: true,
  fullPassedAtSource: true,
  branchFiles: ["src/a.py"],
  baseFiles: ["docs/x.md"],
};
const plan = (facts: CarryFacts) => {
  expect(lib?.planFullCarry).toBeDefined();
  return lib?.planFullCarry?.(facts) ?? null;
};

describe("the full-stage carry plan", () => {
  test("carries only when all four conditions hold", () => {
    expect(plan(GOOD)).toMatchObject({ step: "full", carriedFrom: HEAD_A });
    expect(plan({ ...GOOD, carriedFrom: null })).toBeNull();
    expect(plan({ ...GOOD, samePatch: false })).toBeNull();
    expect(plan({ ...GOOD, fullPassedAtSource: false })).toBeNull();
    expect(plan({ ...GOOD, baseFiles: ["docs/x.md", "src/a.py"] })).toBeNull();
  });

  test("an empty master set from a good git read carries, and the reason lists A and B", () => {
    expect(plan({ ...GOOD, baseFiles: [] })).not.toBeNull();
    const reason = plan(GOOD)?.reason ?? "";
    expect(reason).toContain("A (branch): src/a.py");
    expect(reason).toContain("B (master): docs/x.md");
  });
});

function rig() {
  const root = tempDir("full-carry-");
  const home = tempDir("full-carry-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  const clock = new FakeClock(1_000);
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: REPORT,
      verify: {},
    }),
  );
  let base = BASE_1;
  let head = HEAD_A;
  let tree = TREE_A;
  let delta = "";
  const started: string[] = [];
  const revParse = (args: string[]): string => {
    const answers: [string, string][] = [
      ["--show-toplevel", root],
      ["--git-common-dir", join(root, ".git")],
      ["--quiet", ""],
    ];
    if (args.includes("HEAD^{tree}")) return revTree(args);
    return answers.find(([flag]) => args.includes(flag))?.[1] ?? head;
  };
  const revTree = (args: string[]): string => (args.includes("HEAD") ? `${head}\n${tree}` : tree);
  const diffAnswer = (args: string[]): string => {
    if (!args.includes("--name-only")) return "same diff";
    if (args.includes(HEAD_A)) return "src/a.py\0";
    return args.includes(BASE_1) && args.includes(BASE_2) ? delta : "";
  };
  const gitAnswer = (args: string[]): string => {
    const answers: Record<string, () => string> = {
      "rev-parse": () => revParse(args),
      "merge-base": () => base,
      "patch-id": () => "patch 0000",
      diff: () => diffAnswer(args),
    };
    return answers[args[0] ?? ""]?.() ?? "";
  };
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    const [cmd = "", ...args] = argv;
    let out = "";
    if (cmd === "git") out = gitAnswer(args);
    else started.push(cmd);
    const text = new TextEncoder().encode(out);
    const stream = () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(text);
          c.close();
        },
      });
    return {
      pid: 2_147_483_646,
      stdin: { write() {}, end() {} },
      stdout: stream(),
      stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
      exited: Promise.resolve(0),
      exitCode: 0,
      signalCode: null,
      cwd: o.cwd,
    };
  });
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  const verify = (stage: VerifyStage) =>
    verifyCard(
      { card: CARD, cwd: root, stage, ...(stage === "static" ? { checkPath: check } : {}) },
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
  /** Master gains a commit; the card is rebased onto it by a clean rebase. */
  const rebase = (files: string[]) => {
    base = BASE_2;
    head = HEAD_B;
    tree = TREE_B;
    delta = files.map((f) => `${f}\0`).join("");
    writeFileSync(
      join(root, ".devd", "clean-rebase.json"),
      JSON.stringify({ from_tree: TREE_A, to_head: HEAD_B }),
    );
  };
  return { root, started, verify, rebase, store: store.value };
}

async function firstRound(r: ReturnType<typeof rig>) {
  expect((await r.verify("static")).error).toBeNull();
  expect((await r.verify("full")).error).toBeNull();
}

describe("a full verify after a clean rebase", () => {
  test("carries the PASS: stored under the new key, a result line, no command started", async () => {
    const r = rig();
    await firstRound(r);
    r.rebase(["docs/x.md"]);
    expect((await r.verify("static")).error).toBeNull();
    r.started.length = 0;
    const out = await r.verify("full");
    expect(out.error).toBeNull();
    expect(r.started).toEqual([]);
    const row = r.store.getVerification(CARD, BASE_2, TREE_B, "full", "");
    expect(row?.passed).toBe(true);
    expect(row?.result).toMatchObject({
      carry: { carried_from: HEAD_A, head: HEAD_B, skipped: ["full"] },
    });
    const line = readFileSync(join(r.root, VERIFY_RESULT_FILE), "utf8");
    expect(line).toBe(
      `skipped full: clean rebase with the same patch id; branch and master share no changed file; A (branch): src/a.py; B (master): docs/x.md CARRIED_FROM=${HEAD_A}\n`,
    );
  });

  test("a file both sides changed runs the full stage", async () => {
    const r = rig();
    await firstRound(r);
    r.rebase(["src/a.py"]);
    expect((await r.verify("static")).error).toBeNull();
    r.started.length = 0;
    expect((await r.verify("full")).error).toBeNull();
    expect(r.started).toEqual(["stub-test"]);
  });
});
