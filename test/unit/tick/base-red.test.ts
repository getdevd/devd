/** A red base: detected once, held in code, released by a later passing main commit. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store, type VerifyStage } from "../../../src/core/store.ts";
import type * as BaseRed from "../../../src/tick/base-red.ts";
import type { BaseRedDeps, CheckRun, Exec, RepoWorld } from "../../../src/tick/base-red.ts";
import { runSteps } from "../../../src/tick/steps.ts";
import type { CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import type * as Verify from "../../../src/verify/verify.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded inside the tests, so a base without the module fails by assertion, not by a load error.
const baseRed = await import("../../../src/tick/base-red.ts").catch(() => null);
const verifyMod = await import("../../../src/verify/verify.ts");

/** The value, or an assertion failure when the code under test does not have it yet. */
function need<T>(value: T | null | undefined): T {
  expect(value).not.toBeNull();
  expect(value).toBeDefined();
  if (value === null || value === undefined) throw new Error("missing");
  return value;
}
const baseRedReply: typeof BaseRed.baseRedReply = (deps, at) =>
  need(baseRed?.baseRedReply)(deps, at);
const baseRedPass: typeof BaseRed.baseRedPass = (store, worlds) =>
  need(baseRed?.baseRedPass)(store, worlds);
const failingIds: typeof Verify.failingIds = (out, err) => need(verifyMod.failingIds)(out, err);
const MAIN_RED_EVENT = "main.red";
const MAIN_GREEN_EVENT = "main.green";
const MAIN_RED_HOLD = "main-red";
const BASE_CHECK_TIMEOUT_EVENT = "base-check.timeout";

const REPO = "git@example.invalid:o/app.git";
const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const B = "b".repeat(40);
const B2 = "d".repeat(40);
const B3 = "e".repeat(40);
const T = "test/t.test.ts";
const U = "test/u.test.ts";
const V = "test/v.test.ts";
const TRACKED = ["src/a.ts", T, U, V];

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

/** The commits of the fixture history, oldest first: B, then B2, then B3. */
const HISTORY = [B, B2, B3];
const isAncestor = async (a: string, of: string) =>
  HISTORY.indexOf(a) !== -1 && HISTORY.indexOf(a) <= HISTORY.indexOf(of);

/** A fake runner: the ids that fail on each commit, and a count of runs per commit. */
function fakeRunner(failsOn: Record<string, string[]>) {
  const runs: { commit: string; ids: string[] }[] = [];
  const timeouts = new Set<string>();
  const runner = async (commit: string, ids: readonly string[]): Promise<CheckRun> => {
    runs.push({ commit, ids: [...ids] });
    if (timeouts.has(commit)) return { kind: "timeout" };
    return { kind: "done", failed: ids.filter((id) => failsOn[commit]?.includes(id)) };
  };
  return { runner, runs, timeouts, failsOn };
}

function openStore(): Store {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir("base-red-home-"), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function world(failsOn: Record<string, string[]>) {
  need(baseRed);
  const store = openStore();
  const fake = fakeRunner(failsOn);
  const deps: BaseRedDeps = {
    store,
    repo: REPO,
    runner: fake.runner,
    isAncestor,
  };
  let newest: string | null = B;
  const regated: string[] = [];
  const repoWorld: RepoWorld = {
    ...deps,
    newest: async () => newest,
    regate: (card) => {
      regated.push(card);
      return true;
    },
  };
  return {
    regated,
    store,
    deps,
    fake,
    /** The messages in the chief of staff inbox. */
    told: () => store.messagesOf(["em"]),
    repoWorld,
    moveTo: (commit: string | null) => {
      newest = commit;
    },
    pass: () => baseRedPass(store, [repoWorld]),
  };
}

const eventsOf = (s: Store, kind: string) => s.eventsOfKind(kind);

describe("a red base is seen once", () => {
  test("three cards on B failing T make one row, one event and one message", async () => {
    const w = world({ [B]: [T] });
    const ask = { base: B, failing: [T], evidence: "evidence.txt" };
    for (let i = 0; i < 3; i++) {
      const reply = await baseRedReply(w.deps, ask);
      expect(reply.red).toEqual([T]);
      expect(reply.own).toEqual([]);
    }
    expect(w.store.openBaseRed(REPO)).toHaveLength(1);
    expect(eventsOf(w.store, MAIN_RED_EVENT)).toHaveLength(1);
    expect(w.told()).toHaveLength(1);
    expect(w.fake.runs).toEqual([
      { commit: B, ids: [T] },
      { commit: B, ids: [T] },
    ]);
  });

  test("a failure that passes on the base is the card's own and opens no row", async () => {
    const w = world({ [B]: [T] });
    const reply = await baseRedReply(w.deps, { base: B, failing: [U], evidence: "" });
    expect(reply.red).toEqual([]);
    expect(reply.own).toEqual([U]);
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
    expect(eventsOf(w.store, MAIN_RED_EVENT)).toHaveLength(0);
    expect(w.told()).toHaveLength(0);
  });

  test("T red on the base and U the card's own: T is red, U stays its own", async () => {
    const w = world({ [B]: [T] });
    const reply = await baseRedReply(w.deps, { base: B, failing: [T, U], evidence: "" });
    expect(reply.red).toEqual([T]);
    expect(reply.own).toEqual([U]);
  });

  test("a run that could not be made, or timed out, makes no incident", async () => {
    const w = world({ [B]: [T] });
    w.fake.timeouts.add(B);
    const ask = { base: B, failing: [T], evidence: "" };
    expect((await baseRedReply(w.deps, ask)).red).toEqual([]);
    expect((await baseRedReply(w.deps, ask)).red).toEqual([]);
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
    expect(eventsOf(w.store, MAIN_RED_EVENT)).toHaveLength(0);
    // One timeout event per (repo, commit), though two cards asked.
    expect(eventsOf(w.store, BASE_CHECK_TIMEOUT_EVENT)).toHaveLength(1);
  });
});

describe("release and moves", () => {
  async function redOnB(failsOn: Record<string, string[]>) {
    const w = world(failsOn);
    await baseRedReply(w.deps, { base: B, failing: [T], evidence: "" });
    return w;
  }

  test("a passing B2 releases the row once with one main.green", async () => {
    const w = await redOnB({ [B]: [T], [B2]: [] });
    w.moveTo(B2);
    await w.pass();
    await w.pass();
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
    expect(w.store.baseRed(REPO, T)?.state).toBe("released");
    expect(w.store.baseRed(REPO, T)?.released_by).toBe(B2);
    expect(eventsOf(w.store, MAIN_GREEN_EVENT)).toHaveLength(1);
    // The run on B2 is made once, though two passes saw it.
    expect(w.fake.runs.filter((r) => r.commit === B2)).toHaveLength(1);
  });

  test("B3 still failing moves the row with no event and no message", async () => {
    const w = await redOnB({ [B]: [T], [B3]: [T] });
    w.moveTo(B3);
    await w.pass();
    expect(w.store.baseRed(REPO, T)?.base_commit).toBe(B3);
    expect(w.store.baseRed(REPO, T)?.state).toBe("open");
    expect(eventsOf(w.store, MAIN_RED_EVENT)).toHaveLength(1);
    expect(eventsOf(w.store, MAIN_GREEN_EVENT)).toHaveLength(0);
    expect(w.told()).toHaveLength(1);
  });

  test("a different test V failing on a new commit opens a second row", async () => {
    const w = await redOnB({ [B]: [T], [B2]: [] });
    w.moveTo(B2);
    await w.pass();
    const reply = await baseRedReply(
      { ...w.deps, runner: fakeRunner({ [B3]: [V] }).runner },
      { base: B3, failing: [V], evidence: "" },
    );
    expect(reply.red).toEqual([V]);
    expect(eventsOf(w.store, MAIN_RED_EVENT)).toHaveLength(2);
    expect(w.store.openBaseRed(REPO).map((r) => r.check_id)).toEqual([V]);
  });

  test("a timed-out run on the new commit leaves the row as it was", async () => {
    const w = await redOnB({ [B]: [T] });
    w.fake.timeouts.add(B2);
    w.moveTo(B2);
    await w.pass();
    expect(w.store.baseRed(REPO, T)?.base_commit).toBe(B);
    expect(w.store.baseRed(REPO, T)?.state).toBe("open");
    expect(eventsOf(w.store, MAIN_GREEN_EVENT)).toHaveLength(0);
    expect(eventsOf(w.store, BASE_CHECK_TIMEOUT_EVENT)).toHaveLength(1);
  });

  test("the step does nothing when main has not moved", async () => {
    const w = await redOnB({ [B]: [T] });
    await w.pass();
    expect(w.fake.runs).toHaveLength(2);
  });
});

function finished(exitCode: number): RunOutput {
  return {
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
  };
}

describe("the folder of a released card's gate", () => {
  test("a folder that cannot run the gate does not hide a later one that can", () => {
    const site = need(baseRed?.gateSite);
    const bare = tempDir("base-red-site-");
    const kept = tempDir("base-red-site-");
    mkdirSync(join(kept, ".devd"), { recursive: true });
    writeFileSync(join(kept, ".devd", "check.json"), "{}");
    expect(site([bare, join(bare, "missing"), kept], null)).toEqual({
      cwd: kept,
      check: join(kept, ".devd", "check.json"),
    });
    expect(site([bare], null)).toBeNull();
    // The recorded check file serves any existing folder.
    const recorded = join(bare, "elsewhere.json");
    writeFileSync(recorded, "{}");
    expect(site([join(bare, "missing"), bare, kept], recorded)).toEqual({
      cwd: bare,
      check: recorded,
    });
    expect(site([bare], join(bare, "gone.json"))).toBeNull();
  });
});

describe("a base check that cannot be trusted", () => {
  test("a failed git read is no answer: the run is unknown and nothing is stored", async () => {
    const make = need(baseRed?.checkoutRunner);
    const exec: Exec = async () => finished(128);
    const runner = make({
      root: tempDir("base-red-exec-"),
      testCmd: ["stub-test"],
      exec,
      timeoutMs: 100,
      scratchEnv: {},
    });
    expect(await runner(B, [T])).toEqual({ kind: "none" });
    // Through the check: no answer is stored and no incident opens.
    const w = world({ [B]: [T] });
    const none = { ...w.deps, runner };
    expect((await baseRedReply(none, { base: B, failing: [T], evidence: "" })).red).toEqual([]);
    expect(w.store.baseCheck(REPO, B, T)).toBeNull();
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
  });

  test("a test file that is not on the base commit cannot fail there", async () => {
    const make = need(baseRed?.checkoutRunner);
    const exec: Exec = async () => finished(0);
    const runner = make({
      root: tempDir("base-red-exec-"),
      testCmd: ["stub-test"],
      exec,
      timeoutMs: 100,
      scratchEnv: {},
    });
    expect(await runner(B, [T])).toEqual({ kind: "done", failed: [] });
  });

  test("two cards that ask at once run the check once", async () => {
    const w = world({ [B]: [T] });
    let tail: Promise<unknown> = Promise.resolve();
    const exclusive = (body: () => Promise<void>) => {
      const turn = tail.then(body);
      tail = turn.catch(() => {});
      return turn.then(() => true);
    };
    const deps: BaseRedDeps = { ...w.deps, exclusive };
    const ask = { base: B, failing: [T], evidence: "" };
    await Promise.all([baseRedReply(deps, ask), baseRedReply(deps, ask), baseRedReply(deps, ask)]);
    expect(w.fake.runs).toHaveLength(2);
    expect(eventsOf(w.store, MAIN_RED_EVENT)).toHaveLength(1);
  });

  test("an old red base does not reopen an incident that a later commit released", async () => {
    const w = world({ [B]: [T], [B2]: [] });
    await baseRedReply(w.deps, { base: B, failing: [T], evidence: "" });
    w.moveTo(B2);
    await w.pass();
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
    const again = await baseRedReply(w.deps, { base: B, failing: [T], evidence: "" });
    expect(again.red).toEqual([]);
    expect(again.own).toEqual([]);
    expect(again.stale).toEqual([T]);
    expect(again.text).toContain("rebase on main");
    expect(w.store.openBaseRed(REPO)).toHaveLength(0);
    expect(eventsOf(w.store, MAIN_RED_EVENT)).toHaveLength(1);
    expect(w.store.messagesOf(["em"])).toHaveLength(1);
  });
});

describe("the step hold contains a failing baseRed step", () => {
  test("every pass: one step-failed event each, the other steps run, the row is unchanged", async () => {
    const w = world({ [B]: [T] });
    await baseRedReply(w.deps, { base: B, failing: [T], evidence: "" });
    const before = w.store.baseRed(REPO, T);
    const ran: string[] = [];
    const throwing: RepoWorld = {
      ...w.repoWorld,
      newest: async () => {
        throw new Error("fetch exploded");
      },
    };
    const ctx = { store: w.store };
    for (let i = 0; i < 2; i++) {
      await runSteps(ctx, [
        { name: "other", run: () => void ran.push("other") },
        { name: "baseRed", run: () => baseRedPass(w.store, [throwing]) },
      ]);
    }
    expect(ran).toEqual(["other", "other"]);
    expect(
      eventsOf(w.store, "tick.step-failed").filter((e) => e.data.step === "baseRed"),
    ).toHaveLength(2);
    expect(w.store.baseRed(REPO, T)).toEqual(before);
  });
});

describe("config key", () => {
  test("tick.base_red_timeout_seconds 0 exits non-zero and names the key", async () => {
    const { homeWith, run } = await import("../../helpers/hq-world.ts");
    const clock = new FakeClock(1_700_000_000_000);
    const repo = tempDir();
    const home = homeWith({ projects: { devd: { repo } } });
    const dir = join(home, ".devd");
    mkdirSync(join(dir, "locks"));
    const set = (value: string) =>
      run(["config", "set", "tick.base_red_timeout_seconds", value], {
        home,
        clock,
        env: { DEVD_ROLE: "tl" },
      });
    const bad = await set("0");
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("base_red_timeout_seconds");
    expect((await set("120")).code).toBe(0);
  });
});

describe("the ids of a failed run", () => {
  test("the gate's own lines and a bare bun test run name the files", () => {
    const out = [
      `failed unit file: ${T} (exit 1)`,
      `unit test failed: ${U} > adds`,
      `${V}:`,
      "(fail) subtracts",
    ].join("\n");
    expect(failingIds(out, "")).toEqual([T, U, V].sort());
    expect(failingIds("all passed", "")).toEqual([]);
  });
});

// ---- verifyCard with a spawn stub ------------------------------------------------------

/** The answers of the git stub of the verify rig, by the first git argument. */
function gitStub(args: string[], root: string): { out: string; code: number } {
  const verb = args[0];
  if (verb === "merge-base") return { out: B, code: 0 };
  if (verb === "ls-tree") return { out: TRACKED.join("\0"), code: 0 };
  if (verb === "diff") return { out: "src/a.ts\0", code: 0 };
  if (verb !== "rev-parse") return { out: "", code: 0 };
  if (args.includes("--show-toplevel")) return { out: root, code: 0 };
  if (args.includes("--git-common-dir")) return { out: join(root, ".git"), code: 0 };
  if (args.includes("--quiet")) return { out: "", code: 0 };
  if (!args.includes("HEAD^{tree}")) return { out: HEAD, code: 0 };
  return { out: args.includes("HEAD") ? `${HEAD}\n${TREE}` : TREE, code: 0 };
}

type Rig = {
  /** The test files the targeted run reports failed. */
  targeted?: string[];
  /** The test files the full run reports failed. */
  full?: string[] | undefined;
  baseFails: string[];
};

function rig(setup: Rig) {
  const root = tempDir("base-red-verify-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      verify: {
        targeted_cmd: "stub-targeted {files}",
        test_globs: ["test/**/*.test.ts"],
        affected_cmd: "stub-affected {files}",
        fix_check_cmd: "stub-proof {files}",
      },
    }),
  );
  const failLines = (files: string[], gate: boolean) =>
    files
      .map((f) => (gate ? `failed unit file: ${f} (exit 1)\n` : `${f}:\n(fail) case\n`))
      .join("");
  const answer = (cmd: string, args: string[]) => {
    if (cmd === "git") return { ...gitStub(args, root), err: "" };
    if (cmd === "stub-affected") return { out: `${T}\n${U}\n`, code: 0, err: "" };
    if (cmd === "stub-targeted" && (setup.targeted?.length ?? 0) > 0)
      return { out: "", code: 1, err: failLines(setup.targeted ?? [], false) };
    if (cmd === "stub-test" && (setup.full?.length ?? 0) > 0)
      return { out: failLines(setup.full ?? [], true), code: 1, err: "" };
    return { out: "", code: 0, err: "" };
  };
  const stream = (t: string) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(t));
        c.close();
      },
    });
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const [cmd = "", ...args] = argv;
    const { out, code, err } = answer(cmd, args);
    return {
      pid: 2_147_483_646,
      stdin: { write() {}, end() {} },
      stdout: stream(out),
      stderr: stream(err),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  });
  const w = world({ [B]: setup.baseFails });
  const checkPath = join(root, "check.json");
  writeFileSync(checkPath, JSON.stringify({ no_behaviour: "a docs change" }));
  const clock = new FakeClock(1_000);
  const verify = (card: string, stage: VerifyStage = "static") =>
    verifyCard(
      { card: CardId.parse(card), cwd: root, stage, ...(stage === "static" ? { checkPath } : {}) },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: {},
        store: w.store,
        lockDir: join(root, "locks"),
        notice: () => {},
        reviewPassed: async () => true,
        baseRed: async (at) => baseRedReply(w.deps, at),
      },
    );
  return { ...w, verify, root, setup };
}

describe("verify", () => {
  test("three cards failing T on red B are held: no attempt, no block, no message to them", async () => {
    const r = rig({ targeted: [T], baseFails: [T] });
    for (const card of ["A-1", "A-2", "A-3"]) {
      const out = await r.verify(card);
      expect(out.error?.kind).toBe("main-red");
    }
    expect(r.store.openBaseRed(REPO)).toHaveLength(1);
    expect(eventsOf(r.store, MAIN_RED_EVENT)).toHaveLength(1);
    expect(r.told()).toHaveLength(1);
    expect(r.fake.runs).toHaveLength(2);
    for (const card of ["A-1", "A-2", "A-3"]) {
      expect(r.store.baseRedHoldOf(card)?.check_id).toBe(T);
      // The failed run is kept with its exact failing ids, and no attempt is charged for it.
      const stored = r.store.getVerification(CardId.parse(card), B, TREE, "static", "");
      expect(stored?.passed).toBe(false);
      expect(stored?.result.failing_ids).toEqual([T]);
    }
    expect(eventsOf(r.store, "verify.attempt")).toHaveLength(0);
    expect(eventsOf(r.store, "card.blocked")).toHaveLength(0);
    expect(r.store.asksTo("eng:A-1")).toHaveLength(0);
    expect(MAIN_RED_HOLD).toBe("main-red");
  });

  test("the hold records the check file of the run, for the gate that the release starts", async () => {
    const r = rig({ targeted: [T], baseFails: [T] });
    await r.verify("A-1");
    const path = r.store.heldCheckPath("A-1");
    expect(path).not.toBeNull();
    expect(path?.endsWith("check.json")).toBe(true);
    expect(r.store.heldCheckPath("A-2")).toBeNull();
  });

  test("a release tells each held card once to rebase and verify again", async () => {
    const r = rig({ targeted: [T], baseFails: [T] });
    for (const card of ["A-1", "A-2", "A-3"]) await r.verify(card);
    r.moveTo(B2);
    await r.pass();
    // The gate of each held card starts at the release, with no Engineer action.
    expect([...r.regated].sort()).toEqual(["A-1", "A-2", "A-3"]);
    // A card with no finished verify since the release is tried again in the next pass; a card
    // whose verify has ended is not.
    r.store.appendEvent("verify.attempt", { card: "A-1", outcome: "passed" });
    r.store.appendEvent("verify.attempt", { card: "A-2", outcome: "failed" });
    await r.pass();
    expect([...r.regated].sort()).toEqual(["A-1", "A-2", "A-3", "A-3"]);
    for (const card of ["A-1", "A-2", "A-3"]) {
      const told = r.store.messagesOf([`eng:${card}`]);
      expect(told).toHaveLength(1);
      expect(told[0]?.text).toContain("rebase");
      expect(r.store.baseRedHoldOf(card)).toBeNull();
    }
  });

  test("the folders of a card's Engineer sessions are read newest first", () => {
    const store = openStore();
    const runs: [number, string][] = [
      [1, "/w/one"],
      [2, "/w/two"],
    ];
    for (const [n, cwd] of runs)
      store.insertSession({
        session_id: `s-${n}`,
        name: `eng:A-${n}`,
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd,
        status: "running",
        started_at: n,
        secret_hash: "x",
      });
    // A base without the method fails here by assertion, not by a TypeError.
    expect(typeof store.engineerCwds).toBe("function");
    expect(store.engineerCwds("A-1")).toEqual(["/w/two", "/w/one"]);
    expect(store.engineerCwds("A-9")).toEqual([]);
  });

  test("a card on an old base that main has since passed is held, not charged", async () => {
    const r = rig({ targeted: [T], baseFails: [T] });
    await r.verify("A-1");
    r.moveTo(B2);
    await r.pass();
    await r.pass();
    const attempts = eventsOf(r.store, "verify.attempt").length;
    const out = await r.verify("A-2");
    expect(out.error?.kind).toBe("main-red");
    expect(eventsOf(r.store, "verify.attempt")).toHaveLength(attempts);
    expect(r.store.openBaseRed(REPO)).toHaveLength(0);
    expect(eventsOf(r.store, MAIN_RED_EVENT)).toHaveLength(1);
  });

  test("a card whose own change breaks U is recorded as before, with its ids stored", async () => {
    const r = rig({ targeted: [U], baseFails: [] });
    const out = await r.verify("A-1");
    expect(out.error?.kind).toBe("targeted-failed");
    expect(r.store.openBaseRed(REPO)).toHaveLength(0);
    expect(r.store.baseRedHoldOf("A-1")).toBeNull();
    expect(eventsOf(r.store, "verify.attempt")).toHaveLength(1);
  });

  test("T red on the base and U the card's own: the failure is kept and T is still named red", async () => {
    const r = rig({ targeted: [T, U], baseFails: [T] });
    const out = await r.verify("A-1");
    expect(out.error?.kind).toBe("targeted-failed");
    expect(eventsOf(r.store, "verify.attempt")).toHaveLength(1);
    expect(r.store.baseRedHoldOf("A-1")?.check_id).toBe(T);
  });

  test("a failed targeted run stores the exact failing ids", async () => {
    const r = rig({ targeted: [U, T], baseFails: [] });
    const out = await r.verify("A-1");
    expect(out.error?.kind).toBe("targeted-failed");
    expect(out.error).toMatchObject({ failing: [T, U] });
    const stored = r.store.getVerification(CardId.parse("A-1"), B, TREE, "static", "");
    expect(stored?.result.failing_ids).toEqual([T, U]);
  });

  test("a failed full run stores the exact failing ids", async () => {
    const r = rig({ full: [V, T], baseFails: [] });
    // Stage 1 first, with nothing failing, so that its PASS is stored.
    const full = r.setup.full;
    r.setup.full = [];
    expect((await r.verify("A-1")).error).toBeNull();
    r.setup.full = full;
    const out = await r.verify("A-1", "full");
    expect(out.error?.kind).toBe("tests-failed");
    const stored = r.store.getVerification(CardId.parse("A-1"), B, TREE, "full", "");
    expect(stored?.result.failing_ids).toEqual([T, V]);
  });
});

// ---- the ship gate ----------------------------------------------------------------------

const isAnc = (a: string, b: string) => HISTORY.indexOf(a) <= HISTORY.indexOf(b);
const POSITIONAL = (rest: readonly string[]) => rest.filter((a) => !a.startsWith("--"));

/** The answers of the git stub of the ship gate: the card is one commit on `base`. */
function shipGitStub(args: readonly string[], root: string, base: string) {
  const [cmd = "", ...rest] = args;
  if (cmd === "rev-parse") {
    if (rest.includes("--show-toplevel")) return { out: root, code: 0 };
    if (rest.includes("--git-common-dir")) return { out: join(root, ".git"), code: 0 };
    const revs = POSITIONAL(rest).map((r) => (r.endsWith("^{tree}") ? TREE : HEAD));
    return { out: revs.join("\n"), code: 0 };
  }
  if (cmd === "log" && rest.includes("--reverse"))
    return { out: `${HEAD}\x1fAdd the greeting\n\nThe card adds it.\n\x1e`, code: 0 };
  if (cmd === "merge-base" && !rest.includes("--is-ancestor")) return { out: base, code: 0 };
  if (cmd === "merge-base") {
    const [a = "", b = ""] = POSITIONAL(rest);
    const known = HISTORY.includes(a) && HISTORY.includes(b) && isAnc(a, b);
    return { out: "", code: a === b || known ? 0 : 1 };
  }
  const table: Record<string, string> = {
    "symbolic-ref": "devd/A-1",
    config: REPO,
    remote: REPO,
    diff: "d",
    log: "Add the greeting\n\nThe card adds it.\n",
  };
  return { out: table[cmd] ?? "", code: 0 };
}

describe("ship gate", () => {
  async function ship(base: string, rows: boolean) {
    need(baseRed);
    const { shipCard } = await import("../../../src/ship/ship.ts");
    const { FakeTracker, fakeFactory } = await import("../../helpers/fake-tracker.ts");
    const { openConnection } = await import("../../../src/trackers/cards.ts");
    const { clockDeadline } = await import("../../../src/core/deadline.ts");
    const { LinearId } = await import("../../../src/core/ids.ts");
    const { err, ok } = await import("../../../src/core/result.ts");
    const root = tempDir("base-red-ship-");
    const home = tempDir("base-red-ship-home-");
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(
      join(root, ".devd", "config.json"),
      JSON.stringify({
        lint: ["stub-lint"],
        test: ["stub-test"],
        test_report: ".devd/junit.xml",
        ship_mode: "direct",
      }),
    );
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    if (rows) store.openBaseRedRow(REPO, B, T, "");
    const card = CardId.parse("A-1");
    const stages: VerifyStage[] = ["static", "full"];
    for (const stage of stages) {
      store.putVerification(
        {
          card_id: card,
          base_commit: base,
          tree_id: TREE,
          passed: true,
          verified_at: 1,
          result: { passed: true },
        },
        stage,
      );
    }
    store.recordReviewVerdict({
      card_id: "A-1",
      base_commit: base,
      head_tree: TREE,
      round: 1,
      verdict: "PASS",
      findings: "[]",
    });
    const tracker = new FakeTracker([
      { id: "s-progress", name: "In Progress" },
      { id: "s-review", name: "In Review" },
      { id: "s-done", name: "Done" },
      { id: "s-todo", name: "Todo" },
    ]);
    tracker.put("A-1", "In Progress", "Add a greeting", "Say hello.");
    const access = openConnection(
      {
        connections: {
          one: {
            kind: "linear",
            workspace: "personal",
            team: "A",
            api_key_env: "DEVD_TEST_KEY_ONE",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p1: { repo: "example-handle2/one", connection: "one" } },
      },
      "p1",
      { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      fakeFactory({ one: tracker }).factory,
    );
    if (!access.ok) throw new Error(access.error.kind);
    const pushes: string[][] = [];
    const git = async (req: { readonly args: readonly string[] }) => {
      if (req.args[0] === "push") pushes.push([...req.args]);
      const res = shipGitStub(req.args, root, base);
      return ok({ exitCode: res.code, stdout: res.out, stderr: "" });
    };
    const unused: CodeHostError = { kind: "request-failed", detail: "unused" };
    const unread: Unreadable = { kind: "unreadable", detail: "unused" };
    const host = {
      findPr: async () => err(unused),
      openPr: async () => err(unused),
      prState: async () => unread,
      checksAt: async () => unread,
      branchRules: async () => unread,
      branchProtection: async () => unread,
      merge: async () => err(unused),
    };
    try {
      const outcome = await shipCard(
        { card: LinearId.parse("A-1"), cwd: root, repo: "example-handle2/one" },
        {
          store,
          clock,
          logger: new MemoryLogger(clock),
          git,
          host: () => host,
          tracker: access.value,
          lockDir: join(home, "locks"),
          deadlineMs: 30_000,
          startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
        },
      );
      return { outcome, pushes, store, asks: store.asksTo("eng:A-1").length };
    } finally {
      store.close();
    }
  }
  test("a card on the red commit is held: nothing pushed, no ask", async () => {
    const r = await ship(B, true);
    expect(r.outcome).toMatchObject({ kind: "held", reason: MAIN_RED_HOLD });
    expect(r.pushes).toHaveLength(0);
    expect(r.asks).toBe(0);
  });

  test("a card on B2, newer than the red commit, is not held", async () => {
    const r = await ship(B2, true);
    expect(r.outcome).toEqual({ kind: "merged" });
    expect(r.pushes).toHaveLength(1);
    expect(r.asks).toBe(0);
  });

  test("with no open row the same card is not held", async () => {
    const r = await ship(B, false);
    expect(r.outcome.kind).not.toBe("held");
  });
});
