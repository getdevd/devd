import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store, type VerifyStage } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The code under test is loaded inside each test, so a base without it fails by assertion.
const lib = await import("../../../src/verify/verify.ts");
const hasFullPass = () => {
  expect(Reflect.get(lib, "hasFullPass")).toBeDefined();
  return lib.hasFullPass;
};

const CARD = CardId.parse("MOX-1");
const HEAD_A = "a".repeat(40);
const HEAD_B = "d".repeat(40);
const BASE_1 = "b".repeat(40);
const BASE_2 = "e".repeat(40);
const TAG = "7".repeat(40);
const TREE_A = "c".repeat(40);
const TREE_B = "f".repeat(40);

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

/** The fake answer of `rev-parse <sha>^{tree|commit}`; an unknown sha fails like git. */
function revOf(named: string): string {
  const known: Record<string, [string, string]> = {
    [HEAD_A]: [HEAD_A, TREE_A],
    [HEAD_B]: [HEAD_B, TREE_B],
  };
  if (named === `${TAG}^{commit}`) return HEAD_A;
  if (named === TAG) return TAG;
  if (named === HEAD_A || named === HEAD_B) return named;
  const pair = known[named.replace(/\^\{(tree|commit)\}$/, "")];
  if (pair === undefined) throw new Error("unknown revision");
  return named.endsWith("^{tree}") ? pair[1] : pair[0];
}

function rig() {
  const root = tempDir("has-pass-");
  const home = tempDir("has-pass-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  const clock = new FakeClock(1_000);
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      verify: {},
    }),
  );
  let base = BASE_1;
  let head = HEAD_A;
  let tree = TREE_A;
  let delta = "";
  const spawned: string[][] = [];
  const revParse = (args: string[]): string => {
    const flags: [string, string][] = [
      ["--show-toplevel", root],
      ["--git-common-dir", join(root, ".git")],
      ["--quiet", ""],
    ];
    const flag = flags.find(([f]) => args.includes(f));
    if (flag !== undefined) return flag[1];
    const verified = args.includes("--verify") ? args[args.length - 1] : undefined;
    if (verified !== undefined && verified !== "--quiet") return revOf(verified);
    const named = args.find((a) => /\^\{(tree|commit)\}$/.test(a) && !a.startsWith("HEAD"));
    if (named !== undefined) return revOf(named);
    if (!args.includes("HEAD^{tree}")) return head;
    return args.includes("HEAD") ? `${head}\n${tree}` : tree;
  };
  const diff = (args: string[]): string => {
    if (!args.includes("--name-only")) return "same diff";
    if (args.includes(HEAD_A)) return "src/a.py\0";
    return args.includes(BASE_1) && args.includes(BASE_2) ? delta : "";
  };
  const gitAnswer = (args: string[]): string => {
    const answers: Record<string, () => string> = {
      "rev-parse": () => revParse(args),
      "merge-base": () => (args.includes(HEAD_A) ? BASE_1 : args.includes(HEAD_B) ? BASE_2 : base),
      "patch-id": () => "patch 0000",
      diff: () => diff(args),
    };
    return answers[args[0] ?? ""]?.() ?? "";
  };
  Reflect.set(Bun, "spawn", (argv: string[], o: { cwd?: string }) => {
    spawned.push(argv);
    let failed = false;
    let answer = "";
    try {
      answer = argv[0] === "git" ? gitAnswer(argv.slice(1)) : "";
    } catch {
      failed = true;
    }
    const text = new TextEncoder().encode(answer);
    return {
      pid: 2_147_483_646,
      stdin: { write() {}, end() {} },
      stdout: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(text);
          c.close();
        },
      }),
      stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
      exited: Promise.resolve(failed ? 128 : 0),
      exitCode: failed ? 128 : 0,
      signalCode: null,
      cwd: o.cwd,
    };
  });
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  const deps = {
    clock,
    logger: new MemoryLogger(clock),
    env: {},
    store: store.value,
    lockDir: join(home, "locks"),
    notice: () => {},
    reviewPassed: async () => true,
  };
  const verify = (stage: VerifyStage) =>
    lib.verifyCard(
      { card: CARD, cwd: root, stage, ...(stage === "static" ? { checkPath: check } : {}) },
      deps,
    );
  const ask = (commit?: string) => hasFullPass()(deps, CARD, root, commit);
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
  const snapshot = () =>
    JSON.stringify([
      store.value.fullVerificationsOf(CARD),
      store.value.getVerification(CARD, base, tree, "static"),
      store.value.cardEvents(CARD),
    ]);
  return { root, spawned, verify, ask, rebase, snapshot, store: store.value, tree: () => tree };
}

async function firstRound(r: ReturnType<typeof rig>) {
  expect((await r.verify("static")).error).toBeNull();
  expect((await r.verify("full")).error).toBeNull();
}

describe("devd verify --has-pass", () => {
  test("a stored full PASS for the head tree is pass: own", async () => {
    const r = rig();
    await firstRound(r);
    expect(await r.ask()).toEqual({ pass: true, text: "pass: own" });
  });

  test("a PASS carried over a clean rebase names the earlier head", async () => {
    const r = rig();
    await firstRound(r);
    r.rebase(["docs/x.md"]);
    expect(await r.ask()).toEqual({ pass: true, text: `pass: carried from ${HEAD_A}` });
  });

  test("no full PASS says why", async () => {
    const r = rig();
    expect((await r.verify("static")).error).toBeNull();
    const answer = await r.ask();
    expect(answer.pass).toBe(false);
    expect(answer.text).toContain("no full verify PASS");
  });

  test("a failed full result says why", async () => {
    const r = rig();
    await firstRound(r);
    const row = r.store.getVerification(CARD, BASE_1, TREE_A, "full", "");
    if (row === null) throw new Error("no row");
    r.store.putVerification({ ...row, passed: false }, "full", "");
    const answer = await r.ask();
    expect(answer.pass).toBe(false);
    expect(answer.text).toContain("failed");
  });

  test("a PASS for another tree is no PASS for the head", async () => {
    const r = rig();
    await firstRound(r);
    // The head moved to a new tree with a changed patch: nothing carries.
    r.rebase(["src/a.py"]);
    const answer = await r.ask();
    expect(answer.pass).toBe(false);
    expect(answer.text).toContain(`tree ${TREE_B}`);
  });

  test("a commit is judged by its own tree, not by HEAD", async () => {
    const r = rig();
    await firstRound(r);
    r.rebase(["src/a.py"]);
    expect(await r.ask(HEAD_A)).toEqual({ pass: true, text: "pass: own" });
    const other = await r.ask(HEAD_B);
    expect(other.pass).toBe(false);
    expect(other.text).toContain(`tree ${TREE_B}`);
  });

  test("a commit covered by the carry rules is pass: carried", async () => {
    const r = rig();
    await firstRound(r);
    r.rebase(["docs/x.md"]);
    expect(await r.ask(HEAD_B)).toEqual({ pass: true, text: `pass: carried from ${HEAD_A}` });
  });

  test("an unknown commit is no PASS and says why", async () => {
    const r = rig();
    await firstRound(r);
    const answer = await r.ask("9".repeat(40));
    expect(answer.pass).toBe(false);
    expect(answer.text).toContain("cannot read the head");
  });

  test("a tag object of a passed commit is not a commit", async () => {
    const r = rig();
    await firstRound(r);
    const answer = await r.ask(TAG);
    expect(answer.pass).toBe(false);
    expect(answer.text).toContain("is not a commit");
  });

  test("it writes nothing to the store and starts only git reads", async () => {
    const r = rig();
    await firstRound(r);
    r.rebase(["docs/x.md"]);
    const before = r.snapshot();
    r.spawned.length = 0;
    expect((await r.ask()).pass).toBe(true);
    expect(r.snapshot()).toBe(before);
    expect(r.spawned.length).toBeGreaterThan(0);
    const reads = new Set(["rev-parse", "merge-base", "diff", "patch-id"]);
    for (const argv of r.spawned) {
      expect(argv[0]).toBe("git");
      const sub = argv[1] ?? "";
      // `config` is allowed only as a read: `config --get <key>`.
      const isRead =
        reads.has(sub) || (sub === "config" && argv[2] === "--get" && argv.length === 4);
      expect(isRead).toBe(true);
    }
  });
});
