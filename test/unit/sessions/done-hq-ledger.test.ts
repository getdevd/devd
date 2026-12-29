/**
 * The landing facts that `devd done`, the waiver check and the landed-worktree cleanup read
 * on a worker come from HQ. The worker's own store holds conflicting facts on purpose.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type CardRow, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { HQ_SSH, HqWorld, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const AAA = "a".repeat(40);
const BBB = "b".repeat(40);
const PASS = JSON.stringify([{ n: 1, verdict: "PASS", evidence: "ok" }]);
const FAIL = JSON.stringify([{ n: 1, verdict: "FAIL", evidence: "no" }]);

const unexpected = async (): Promise<never> => {
  throw new Error("these tests start no session");
};

class NoRunner implements SessionRunner {
  start = unexpected;
  stop: SessionRunner["stop"] = unexpected;
  resume = unexpected;
  status: SessionRunner["status"] = unexpected;
  usage: SessionRunner["usage"] = unexpected;
  buckets: SessionRunner["buckets"] = unexpected;
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  detach: SessionRunner["detach"] = unexpected;
  once = unexpected;
}

const row = (merge_time: number | null): CardRow => ({
  card_id: CARD,
  repo: "/r/r",
  card_class: null,
  spawn_time: 1,
  merge_time,
  wall_time_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
});

type Facts = {
  readonly merged: boolean;
  readonly commit: string;
  readonly verdict: { readonly verdict: "PASS" | "FAIL"; readonly criteria: string } | null;
};

function seed(s: Store, f: Facts, card: CardId = CARD) {
  s.upsertCard({ ...row(f.merged ? 1_000 : null), card_id: card });
  s.recordLanding(card, f.commit);
  if (f.verdict !== null)
    s.recordPmvVerdict(
      { card_id: card, commit_sha: f.commit, ...f.verdict },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
}

/** HQ holds `hq`, the worker's own store holds `worker`. */
function setup(
  hq: Facts,
  worker: Facts,
  opts: { card?: CardId; runner?: SessionRunner; env?: Record<string, string> } = {},
) {
  const seeded = opts.card ?? CARD;
  const clock = new FakeClock(5_000);
  const world = new HqWorld(clock);
  world.store((s) => seed(s, hq, seeded));
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", hq: HQ_SSH }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const local = opened.value;
  seed(local, worker, seeded);
  const done = async (argv: readonly string[] = ["done", "--card", "A-1"]) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...SESSION_ENV, DEVD_CARD: "A-1", ...opts.env },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => opts.runner ?? new NoRunner(),
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
      transport: world,
    };
    // The command opens its own connection; release ours so the file is never held twice.
    return { code: await main(argv, deps), out, err };
  };
  return { world, local, clock, done };
}

const HQ_PASS: Facts = { merged: true, commit: AAA, verdict: { verdict: "PASS", criteria: PASS } };
const W_FAIL: Facts = { merged: true, commit: BBB, verdict: { verdict: "FAIL", criteria: FAIL } };

describe("devd done on a worker", () => {
  test("HQ's PASS for its landed commit lets done proceed over the worker's FAIL", async () => {
    const t = setup(HQ_PASS, W_FAIL);
    const res = await t.done();
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(t.local.cardEvents("A-1").some((e) => e.kind === "card.done")).toBe(true);
  });

  test("HQ's FAIL (not waived) keeps the card open over the worker's PASS", async () => {
    const t = setup(
      { merged: true, commit: AAA, verdict: { verdict: "FAIL", criteria: FAIL } },
      { merged: true, commit: BBB, verdict: { verdict: "PASS", criteria: PASS } },
    );
    const res = await t.done();
    expect(res.code).toBe(1);
    expect(res.out + res.err).toContain("open failures at criteria 1");
    expect(t.local.cardEvents("A-1").some((e) => e.kind === "card.done")).toBe(false);
    expect(t.local.cardEvents("A-1").some((e) => e.kind === "card.held")).toBe(false);
  });

  test("done accepts a failed criterion that carries an owner-order waiver", async () => {
    const failed: Facts = {
      merged: true,
      commit: AAA,
      verdict: { verdict: "FAIL", criteria: FAIL },
    };
    const t = setup(failed, failed);
    expect((await t.done()).code).toBe(1);
    expect(t.local.cardEvents("A-1").some((e) => e.kind === "card.done")).toBe(false);
    // The waiver lives on HQ: a worker's own copy decides nothing.
    t.world.store((s) =>
      s.appendEvent("pmv.waived", {
        card: "A-1",
        commit: AAA,
        criterion: 1,
        reason: "waive them - I am saying this",
        by: "owner",
        owner_order: true,
      }),
    );
    const res = await t.done();
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(t.local.cardEvents("A-1").some((e) => e.kind === "card.done")).toBe(true);
  });

  test("a worker cannot finish an HQ command-failure verdict using a local waiver", async () => {
    const criteria = JSON.stringify([
      { n: 1, verdict: "FAIL", evidence: "no", command_failure: "exit 23" },
    ]);
    const t = setup(
      { merged: true, commit: AAA, verdict: { verdict: "FAIL", criteria } },
      { merged: true, commit: BBB, verdict: null },
    );
    t.local.appendEvent("pmv.waived", {
      card: "A-1",
      commit: AAA,
      criterion: 1,
      reason: "disposable test",
      by: "owner",
      owner_order: true,
    });
    const res = await t.done();
    expect(res.code).toBe(1);
    expect(res.out + res.err).toContain("open failures at criteria 1");
    expect(t.local.cardEvents("A-1").some((e) => e.kind === "card.done")).toBe(false);
  });

  test("a merge time on the worker but none on HQ is refused as not landed", async () => {
    const t = setup({ ...HQ_PASS, merged: false }, { ...W_FAIL, merged: true });
    const res = await t.done();
    expect(res.code).toBe(1);
    expect(res.err).toContain("has not landed");
  });

  test("HQ down at the first read refuses with HQ down, retry and writes nothing", async () => {
    const t = setup(HQ_PASS, W_FAIL);
    t.world.failIf = () => ({ kind: "unreachable", detail: "no route" });
    const res = await t.done();
    expect(res.code).toBe(1);
    expect(res.err).toContain("HQ down, retry");
    expect(t.local.cardEvents("A-1").some((e) => e.kind === "card.done")).toBe(false);
  });
});

describe("devd done --blocked on a worker", () => {
  /** HQ's engineer row for MOX-1 is live; the worker's copy of it is already gone. */
  function blocked() {
    const t = setup(HQ_PASS, W_FAIL);
    t.local.insertSession({
      session_id: SESSION_ENV.DEVD_SESSION_ID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: SESSION_ENV.DEVD_SESSION_ID,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    t.local.recordSessionExit(SESSION_ENV.DEVD_SESSION_ID, null);
    return t;
  }
  const run = (t: ReturnType<typeof blocked>, why: string) =>
    t.done(["stuck", why, "--cause", "c", "--tried", "t", "--card", "MOX-1"]);

  test("the block and the exit reason are written on HQ", async () => {
    const t = blocked();
    const res = await run(t, "which greeting?");
    expect(res.code).toBe(0);
    const events = t.world.store((s) => s.cardEvents("MOX-1"));
    expect(events.filter((e) => e.kind === "card.blocked").map((e) => e.data)).toEqual([
      {
        card: "MOX-1",
        session: SESSION_ENV.DEVD_SESSION_ID,
        reason: "which greeting? / Cause: c / Tried: t",
      },
    ]);
    expect(t.world.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
  });

  test("HQ unreachable: refused, nothing changes on HQ", async () => {
    const t = blocked();
    t.world.failIf = () => ({ kind: "unreachable", detail: "no route" });
    const res = await run(t, "which greeting?");
    expect(res.code).toBe(1);
    expect(res.err).toContain("could not record the block on HQ");
    expect(t.world.row()).toMatchObject({ status: "running", exit_reason: null });
    expect(t.world.store((s) => s.cardEvents("MOX-1"))).toEqual([]);
  });
});

describe("devd stuck on a worker", () => {
  test("a live Engineer: HQ holds the block and exactly one ask when the handoff starts", async () => {
    const asksOnHq = (t: ReturnType<typeof setup>) =>
      t.world
        .store((s) => s.messagesOf(["tl:devd"]))
        .filter((m) => m.type === "ask")
        .map((m) => [m.from_addr, m.to_addr, m.text]);
    const runner = new (class extends NoRunner {
      override status: SessionRunner["status"] = async () => ok("running");
      override usage: SessionRunner["usage"] = async () => ok(null);
      override buckets: SessionRunner["buckets"] = async () => ok(null);
      readonly seen: unknown[] = [];
      onDetach: () => void = () => {};
      onDetached: (handoffId: string) => void = () => {};
      override detach: SessionRunner["detach"] = async (argv) => {
        this.onDetach();
        this.onDetached(argv[1] ?? "");
        return ok(undefined);
      };
    })();
    const t = setup(HQ_PASS, W_FAIL, { runner });
    runner.onDetached = (handoff_id) =>
      t.local.appendEvent("done.handoff-completed", { handoff_id });
    t.local.insertSession({
      session_id: SESSION_ENV.DEVD_SESSION_ID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: SESSION_ENV.DEVD_SESSION_ID,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    let atDetach: unknown = null;
    runner.onDetach = () => {
      atDetach = {
        asks: asksOnHq(t),
        blocked: t.world
          .store((s) => s.cardEvents("MOX-1"))
          .filter((e) => e.kind === "card.blocked").length,
      };
    };
    const res = await t.done(["stuck", "which greeting?", "--cause", "c", "--tried", "t"]);
    expect(res.code).toBe(0);
    const ask = [
      SESSION_ENV.DEVD_SESSION_ID,
      "tl:devd",
      "which greeting? / Cause: c / Tried: t\nCard: MOX-1; project: devd",
    ];
    expect(atDetach).toEqual({ asks: [ask], blocked: 1 });
    expect(asksOnHq(t)).toEqual([ask]);
    expect(t.local.messagesOf(["tl:devd"]).filter((m) => m.type === "ask")).toEqual([]);
  });

  test("the block and exit reason are written on HQ, and one ask from the Engineer reaches its TL there", async () => {
    const t = setup(HQ_PASS, W_FAIL);
    t.local.insertSession({
      session_id: SESSION_ENV.DEVD_SESSION_ID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: SESSION_ENV.DEVD_SESSION_ID,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    t.local.recordSessionExit(SESSION_ENV.DEVD_SESSION_ID, null);
    const res = await t.done(["stuck", "which greeting?", "--cause", "c", "--tried", "t"]);
    expect(res.code).toBe(0);
    const events = t.world.store((s) => s.cardEvents("MOX-1"));
    expect(events.filter((e) => e.kind === "card.blocked").map((e) => e.data)).toEqual([
      {
        card: "MOX-1",
        session: SESSION_ENV.DEVD_SESSION_ID,
        reason: "which greeting? / Cause: c / Tried: t",
      },
    ]);
    expect(t.world.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    const asks = t.world.store((s) => s.messagesOf(["tl:devd"])).filter((m) => m.type === "ask");
    expect(asks.map((m) => [m.from_addr, m.to_addr, m.text])).toEqual([
      [
        SESSION_ENV.DEVD_SESSION_ID,
        "tl:devd",
        "which greeting? / Cause: c / Tried: t\nCard: unavailable; project: unavailable",
      ],
    ]);
    expect(t.local.messagesOf(["tl:devd"]).filter((m) => m.type === "ask")).toEqual([]);
  });

  test("HQ unreachable: refused with exit 1, nothing changes on HQ and no message is stored", async () => {
    const t = setup(HQ_PASS, W_FAIL);
    t.local.insertSession({
      session_id: SESSION_ENV.DEVD_SESSION_ID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: SESSION_ENV.DEVD_SESSION_ID,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    t.local.recordSessionExit(SESSION_ENV.DEVD_SESSION_ID, null);
    t.world.failIf = () => ({ kind: "unreachable", detail: "no route" });
    const res = await t.done(["stuck", "which greeting?", "--cause", "c", "--tried", "t"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("could not record the block on HQ");
    expect(t.world.row()).toMatchObject({ status: "running", exit_reason: null });
    expect(t.world.store((s) => s.cardEvents("MOX-1"))).toEqual([]);
    expect(t.local.messagesOf(["tl:devd"]).filter((m) => m.type === "ask")).toEqual([]);
  });
});

describe("devd done on a worker reaches HQ", () => {
  const MOX = CardId.parse("MOX-1");
  const OUTCOME = { card: "MOX-1", session: SID };
  const OUTSIDE = {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: "00000000-0000-4000-8000-0000000000c9",
  };

  class RecordingRunner extends NoRunner {
    readonly stops: string[] = [];
    readonly detaches: (readonly string[])[] = [];
    onStop: () => void = () => {};
    onDetach: () => void = () => {};
    /** The detached call's result, as `devd done-handoff` records it. */
    onDetached: (handoffId: string) => void = () => {};
    override status: SessionRunner["status"] = async () => ok("running");
    override usage: SessionRunner["usage"] = async () => ok(null);
    override buckets: SessionRunner["buckets"] = async () => ok(null);
    override stop: SessionRunner["stop"] = async (ref) => {
      this.onStop();
      this.stops.push(ref.sessionId);
      return ok("stopped");
    };
    override detach: SessionRunner["detach"] = async (argv) => {
      this.onDetach();
      this.detaches.push(argv);
      this.onDetached(argv[1] ?? "");
      return ok(undefined);
    };
  }

  function worker(env: Record<string, string> = {}, hq: Facts = HQ_PASS) {
    const runner = new RecordingRunner();
    const t = setup(hq, hq, { card: MOX, runner, env });
    runner.onDetached = (handoff_id) =>
      t.local.appendEvent("done.handoff-completed", { handoff_id });
    t.local.insertSession({
      session_id: SID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: SID,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    if (env.DEVD_SESSION_ID) {
      const other: NewSession = {
        session_id: env.DEVD_SESSION_ID,
        name: "tl:devd",
        role: "tl",
        card_id: null,
        project: "devd",
        machine: "hq",
        runtime: "claude",
        handle: env.DEVD_SESSION_ID,
        cwd: "/w",
        status: "running",
        started_at: 1,
      };
      t.local.insertSession(other);
      t.world.store((s) => s.insertSession(other));
    }
    const run = () => t.done(["done", "--card", "MOX-1"]);
    const doneOn = (s: Store) =>
      s
        .cardEvents("MOX-1")
        .filter((e) => e.kind === "card.done")
        .map((e) => e.data);
    const hqDone = () => t.world.store(doneOn);
    // The record of the command's own result is not a write of the done.
    const hqCalls = (op: string) =>
      t.world.calls.filter(
        (c) =>
          c.argv.includes("hq-store") &&
          c.argv.includes(op) &&
          !c.argv.some((a) => a.includes('"kind":"command.')),
      );
    return { ...t, runner, run, doneOn, hqDone, hqCalls };
  }
  const FAILED = "devd done: refused: could not record the done on HQ, nothing was changed: ";

  test("inside, a held card: HQ holds card.held and the done exit, and no card.done", async () => {
    const unchecked: Facts = { merged: true, commit: AAA, verdict: null };
    const t = worker({}, unchecked);
    const res = await t.run();
    expect(res.code).toBe(0);
    const held = t.world.store((s) => s.cardEvents("MOX-1")).filter((e) => e.kind === "card.held");
    expect(held).toHaveLength(1);
    expect(t.hqDone()).toEqual([]);
    expect(t.world.row()).toMatchObject({ status: "gone", exit_reason: "done" });
  });

  test("inside: HQ holds the done and the exit reason before the handoff", async () => {
    const t = worker();
    let seen: { done: unknown[]; row: unknown } | null = null;
    t.runner.onDetach = () => {
      seen = { done: t.hqDone(), row: t.world.row() };
    };
    const res = await t.run();
    expect(res.code).toBe(0);
    expect(seen).toMatchObject({ done: [OUTCOME], row: { status: "gone", exit_reason: "done" } });
    expect(t.hqDone()).toEqual([OUTCOME]);
    expect(t.doneOn(t.local)).toEqual([OUTCOME]);
    expect(t.world.row()).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(t.world.store((s) => s.messagesOf(["tl:devd"])).map((m) => m.text)).toContain(
      "MOX-1 ended (done)",
    );
    expect(t.world.store((s) => s.hasCardDone("MOX-1"))).toBe(true);
    expect(t.runner.detaches).toHaveLength(1);
    expect(t.runner.stops).toEqual([]);
    expect(t.local.latestHandoff("MOX-1")).not.toBeNull();
  });

  test("outside: HQ already holds the done when the session is stopped", async () => {
    const t = worker(OUTSIDE);
    let seen: { done: unknown[]; row: unknown } | null = null;
    t.runner.onStop = () => {
      seen = { done: t.hqDone(), row: t.world.row() };
    };
    const res = await t.run();
    expect(res.code).toBe(0);
    expect(seen).not.toBeNull();
    expect(seen).toMatchObject({ done: [OUTCOME], row: { status: "gone", exit_reason: "done" } });
    expect(t.doneOn(t.local)).toEqual([OUTCOME]);
    expect(t.runner.stops).toHaveLength(1);
    expect(t.runner.detaches).toEqual([]);
    expect(t.local.latestHandoff("MOX-1")).toBeNull();
    expect(t.local.getSession(SID)).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(t.hqCalls("recordOutcome")).toHaveLength(1);
    expect(t.hqCalls("appendEvent")).toHaveLength(0);
    expect(t.hqCalls("recordSessionExit")).toHaveLength(0);
  });

  const forms: [string, Record<string, string>][] = [
    ["inside", {}],
    ["outside", OUTSIDE],
  ];
  for (const [label, env] of forms) {
    test(`${label}: recordOutcome unreachable refuses and changes nothing`, async () => {
      const t = worker(env);
      t.world.failIf = (c) =>
        c.argv.includes("recordOutcome") ? { kind: "unreachable", detail: "no route" } : null;
      const res = await t.run();
      expect(res.code).toBe(1);
      expect(res.err.startsWith(`${FAILED}HQ down, retry`)).toBe(true);
      expect(t.hqCalls("recordOutcome")).toHaveLength(4);
      expect(t.hqDone()).toEqual([]);
      expect(t.world.row()).toMatchObject({ status: "running" });
      expect(t.doneOn(t.local)).toEqual([]);
      expect(t.local.latestHandoff("MOX-1")).toBeNull();
      expect(t.runner.stops).toEqual([]);
      expect(t.runner.detaches).toEqual([]);
    });
  }

  test("a rerun after the local done makes no HQ write", async () => {
    const t = worker(OUTSIDE);
    t.local.appendEvent("card.done", OUTCOME);
    const res = await t.run();
    expect(res.code).toBe(0);
    expect(t.hqCalls("appendEvent")).toHaveLength(0);
    expect(t.hqCalls("recordSessionExit")).toHaveLength(0);
    expect(t.doneOn(t.local)).toEqual([OUTCOME]);
    expect(t.runner.stops).toHaveLength(1);
  });

  test("without DEVD_SESSION_ID the worker makes no HQ write", async () => {
    const t = worker({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "" });
    const res = await t.run();
    expect(res.code).toBe(0);
    expect(t.hqCalls("appendEvent")).toHaveLength(0);
    expect(t.hqCalls("recordSessionExit")).toHaveLength(0);
    expect(t.doneOn(t.local)).toEqual([OUTCOME]);
    expect(t.runner.stops).toHaveLength(1);
  });
});
