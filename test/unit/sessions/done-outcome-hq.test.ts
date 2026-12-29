/**
 * `devd done` on a worker records its outcome with HQ's idempotent `recordOutcome`, so a
 * lost reply cannot make HQ hold `card.done` or `card.blocked` twice.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { HQ_SSH, HqWorld, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const PASS = JSON.stringify([{ n: 1, verdict: "PASS", evidence: "ok" }]);
const unexpected = async (): Promise<never> => {
  throw new Error("these tests start no session");
};
const NO_USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};

class Runner implements SessionRunner {
  start = unexpected;
  stop: SessionRunner["stop"] = async () => ok("stopped");
  resume = unexpected;
  status: SessionRunner["status"] = async () => ok("running");
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  /** The detached call's result, as `devd done-handoff` records it. */
  onDetached: (handoffId: string) => void = () => {};
  detach: SessionRunner["detach"] = async (argv) => {
    this.onDetached(argv[1] ?? "");
    return ok(undefined);
  };
  once = unexpected;
}

function seedCard(s: Store, card: CardId) {
  s.upsertCard({
    card_id: card,
    repo: "/r/r",
    card_class: null,
    spawn_time: 1,
    merge_time: 1_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  s.recordLanding(card, COMMIT);
  s.recordPmvVerdict(
    { card_id: card, commit_sha: COMMIT, verdict: "PASS", criteria: PASS },
    NO_USAGE,
  );
}

/** A worker for MOX-1 (session SID, seeded in both stores) unless `session` is false. */
function setup(session = true) {
  const card = CardId.parse(session ? "MOX-1" : "A-1");
  const clock = new FakeClock(5_000);
  const world = new HqWorld(clock);
  world.store((s) => seedCard(s, card));
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", hq: HQ_SSH }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const local = opened.value;
  seedCard(local, card);
  if (session)
    local.insertSession({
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
  const run = async (argv: readonly string[], env: Record<string, string> = {}) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...SESSION_ENV, DEVD_CARD: card, ...env },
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
      runner: () => {
        const r = new Runner();
        r.onDetached = (handoff_id) => local.appendEvent("done.handoff-completed", { handoff_id });
        return r;
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
      transport: world,
    };
    return { code: await main(argv, deps), out, err };
  };
  const done = () => run(["done", "--card", card]);
  const block = (why: string) => run(["done", "--card", card, "--blocked", why]);
  // The record of the command's own result is not a write of the done.
  const calls = (op: string) =>
    world.calls.filter(
      (c) =>
        c.argv.includes("hq-store") &&
        c.argv.includes(op) &&
        !c.argv.some((a) => a.includes('"kind":"command.')),
    );
  const sent = (op: string) =>
    calls(op).map((c) => JSON.parse(c.argv[c.argv.indexOf(op) + 1] ?? "null"));
  const events = (kind: string) =>
    world.store((s) => s.cardEvents(card)).filter((e) => e.kind === kind);
  const exits = () =>
    world.store((s) => s.sessionEvents(SID)).filter((e) => e.kind === "session.exit");
  const exitTells = () =>
    world.store((s) => s.messagesOf(["tl:devd"])).filter((m) => m.text.includes("ended ("));
  const localEvents = (kind: string) => local.cardEvents(card).filter((e) => e.kind === kind);
  const DOWN: TransportError = { kind: "unreachable", detail: "no route" };
  return {
    world,
    local,
    clock,
    run,
    done,
    block,
    calls,
    sent,
    events,
    exits,
    exitTells,
    localEvents,
    DOWN,
  };
}

/** Loaded inside the tests and asserted, so a base without the function fails by assertion. */
async function loadOutcomeId() {
  const mod = await import("../../../src/cli/done.ts").catch(() => null);
  expect(mod?.outcomeId).toBeDefined();
  const fn = mod?.outcomeId;
  if (fn === undefined) throw new Error("no outcomeId");
  return fn;
}

describe("outcomeId", () => {
  // The hex of: printf '%s' '["A-1","s1",0,"done"]' | sha256sum
  const FIXED = "5a72a66f5d85621f1f4723fc5826f71784d6cad6766704275c6ff265390c7112";

  test("a fixed input gives a pinned hex string", async () => {
    const outcomeId = await loadOutcomeId();
    expect(outcomeId("A-1", "s1", 0, "done")).toBe(FIXED);
    expect(outcomeId("A-1", "s1", 0, "done")).toBe(outcomeId("A-1", "s1", 0, "done"));
  });

  test("changing any one part changes the id", async () => {
    const outcomeId = await loadOutcomeId();
    const others = [
      outcomeId("A-2", "s1", 0, "done"),
      outcomeId("A-1", "s2", 0, "done"),
      outcomeId("A-1", "s1", 1, "done"),
      outcomeId("A-1", "s1", 0, "blocked"),
    ];
    expect(new Set([FIXED, ...others]).size).toBe(5);
  });

  test("a held outcome's reason is part of the id, and the same reason keeps it", async () => {
    const outcomeId = await loadOutcomeId();
    const first = outcomeId("A-1", "s1", 0, "held", "no verdict");
    expect(outcomeId("A-1", "s1", 0, "held", "no verdict")).toBe(first);
    expect(outcomeId("A-1", "s1", 0, "held", "criteria failed")).not.toBe(first);
  });
});

describe("devd done on a worker records with recordOutcome", () => {
  const DONE = { card: "MOX-1", session: SID };

  test("a success makes one sessionAttempt and one recordOutcome, and no old op", async () => {
    const t = setup();
    const res = await t.done();
    expect(res.code).toBe(0);
    expect(t.events("card.done").map((e) => e.data)).toEqual([DONE]);
    expect(t.world.row()).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(t.calls("sessionAttempt")).toHaveLength(1);
    expect(t.calls("recordOutcome")).toHaveLength(1);
    expect(t.calls("appendEvent")).toHaveLength(0);
    expect(t.calls("recordSessionExit")).toHaveLength(0);
  });

  test("a lost reply is retried after 2000 ms with the same id: one event, one tell", async () => {
    const t = setup();
    let lost = 0;
    t.world.loseReplyIf = (c) => (c.argv.includes("recordOutcome") && lost++ === 0 ? t.DOWN : null);
    const res = await t.done();
    expect(res.code).toBe(0);
    expect(t.events("card.done")).toHaveLength(1);
    expect(t.exits()).toHaveLength(1);
    expect(t.exitTells()).toHaveLength(1);
    const calls = t.calls("recordOutcome");
    expect(calls).toHaveLength(2);
    const [a, b] = t.sent("recordOutcome");
    expect(a.outcome_id).toBe(b.outcome_id);
    expect((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0)).toBe(2_000);
  });

  test("a restarted done after every reply was lost leaves one card.done", async () => {
    const t = setup();
    t.world.loseReplyIf = (c) => (c.argv.includes("recordOutcome") ? t.DOWN : null);
    const first = await t.done();
    expect(first.code).toBe(1);
    expect(first.err).toContain("HQ down, retry");
    const at = t.calls("recordOutcome").map((c) => c.at);
    expect(at.slice(1).map((x, i) => x - (at[i] ?? 0))).toEqual([2_000, 5_000, 15_000]);
    expect(t.localEvents("card.done")).toEqual([]);
    expect(t.events("card.done")).toHaveLength(1);
    t.world.loseReplyIf = () => null;
    const second = await t.done();
    expect(second.code).toBe(0);
    expect(t.events("card.done")).toHaveLength(1);
    const ids = t.sent("recordOutcome").map((x) => x.outcome_id);
    expect(new Set(ids).size).toBe(1);
  });

  test("a card with no session row sends null session and attempt, once", async () => {
    const t = setup(false);
    expect((await t.done()).code).toBe(0);
    expect(t.calls("sessionAttempt")).toHaveLength(0);
    expect(t.sent("recordOutcome")).toMatchObject([{ session_id: null, attempt: null }]);
    expect(t.events("card.done")).toHaveLength(1);
    // The local done event stops the repeat before any HQ call.
    expect((await t.done()).code).toBe(0);
    expect(t.events("card.done")).toHaveLength(1);
  });
});

describe("devd done --blocked on a worker records with recordOutcome", () => {
  const BLOCK = { card: "MOX-1", session: SID, reason: "why" };

  test("a lost reply on the first call: one event, one exit, one tell", async () => {
    const t = setup();
    let lost = 0;
    t.world.loseReplyIf = (c) => (c.argv.includes("recordOutcome") && lost++ === 0 ? t.DOWN : null);
    expect((await t.block("why")).code).toBe(0);
    expect(t.events("card.blocked").map((e) => e.data)).toEqual([BLOCK]);
    expect(t.world.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(t.exits()).toHaveLength(1);
    expect(t.exitTells()).toHaveLength(1);
    expect(t.sent("recordOutcome")).toHaveLength(2);
    const [a, b] = t.sent("recordOutcome");
    expect(a.outcome_id).toBe(b.outcome_id);
    expect(t.calls("appendEvent")).toHaveLength(0);
  });

  test("a restarted block leaves one event; other text in the same attempt is refused", async () => {
    const t = setup();
    t.world.loseReplyIf = (c) => (c.argv.includes("recordOutcome") ? t.DOWN : null);
    const first = await t.block("why");
    expect(first.code).toBe(1);
    expect(first.err).toContain("HQ down, retry");
    expect(t.localEvents("card.blocked")).toEqual([]);
    expect(t.events("card.blocked")).toHaveLength(1);
    t.world.loseReplyIf = () => null;
    expect((await t.block("why")).code).toBe(0);
    expect(t.events("card.blocked").map((e) => e.data)).toEqual([BLOCK]);
    expect(t.exitTells()).toHaveLength(1);
    const ids = t.sent("recordOutcome").map((x) => x.outcome_id);
    expect(new Set(ids).size).toBe(1);
    const before = t.world.store((s) => s.cardEvents("MOX-1"));
    const other = await t.block("other");
    expect(other.code).toBe(1);
    expect(other.err).toContain("other content");
    expect(t.world.store((s) => s.cardEvents("MOX-1"))).toEqual(before);
  });

  test("after a resume the block has a new attempt and a stale attempt is refused", async () => {
    const t = setup();
    const before = (await loadOutcomeId())("MOX-1", SID, 0, "blocked");
    t.world.store((s) => {
      s.recordSessionExit(SID, "blocked");
      s.markSessionResumed(SID);
    });
    t.local.recordSessionExit(SID, null);
    t.local.markSessionResumed(SID);
    expect((await t.block("why")).code).toBe(0);
    const [req] = t.sent("recordOutcome");
    expect(req.attempt).toBeGreaterThan(0);
    expect(req.outcome_id).not.toBe(before);
    const direct = t.world.store((s) => {
      try {
        s.recordOutcome({
          outcome_id: before,
          card: "MOX-1",
          session_id: SID,
          attempt: 0,
          form: "blocked",
          data: { card: "MOX-1", session: SID, reason: "why" },
          reason: "blocked",
        });
        return "recorded";
      } catch (e) {
        return String(e);
      }
    });
    expect(direct).toContain("not the current attempt");
  });

  test("the session is resumed between the lookup and the op: refused, nothing recorded", async () => {
    const t = setup();
    t.world.failIf = (c) => {
      if (!c.argv.includes("recordOutcome")) return null;
      t.world.store((s) => {
        s.recordSessionExit(SID, "blocked");
        s.markSessionResumed(SID);
      });
      return null;
    };
    const res = await t.block("why");
    expect(res.code).toBe(1);
    expect(res.err).toContain("not the current attempt");
    expect(t.localEvents("card.blocked")).toEqual([]);
    expect(
      t.world.store((s) => s.cardEvents("MOX-1")).filter((e) => e.kind === "card.blocked"),
    ).toEqual([]);
    expect(t.world.row()).toMatchObject({ status: "running" });
  });

  test("an unreachable attempt lookup retries, then refuses with no recordOutcome", async () => {
    const t = setup();
    t.world.failIf = (c) => (c.argv.includes("sessionAttempt") ? t.DOWN : null);
    const res = await t.block("why");
    expect(res.code).toBe(1);
    expect(res.err).toContain("HQ down, retry");
    const at = t.calls("sessionAttempt").map((c) => c.at);
    expect(at.slice(1).map((x, i) => x - (at[i] ?? 0))).toEqual([2_000, 5_000, 15_000]);
    expect(t.calls("recordOutcome")).toHaveLength(0);
    expect(t.localEvents("card.blocked")).toEqual([]);
    expect(t.events("card.blocked")).toEqual([]);
  });

  test("a lookup HQ refuses (unknown session) ends with HQ's text, for done and --blocked", async () => {
    const t = setup();
    // The worker's newest Engineer row is one HQ has never seen.
    t.local.recordSessionExit(SID, "done");
    const other = "00000000-0000-4000-8000-0000000000d1";
    t.local.insertSession({
      session_id: other,
      name: "eng:MOX-1-b",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: other,
      cwd: "/w",
      status: "running",
      started_at: 2,
    });
    const snapshot = () => [
      t.local
        .cardEvents("MOX-1")
        .map((e) => e.kind)
        .filter((k) => !k.startsWith("command.")),
      t.world
        .store((x) => x.cardEvents("MOX-1"))
        .map((e) => e.kind)
        .filter((k) => !k.startsWith("command.")),
    ];
    const before = snapshot();
    const asOther = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: other };
    const runs = [
      await t.done(),
      await t.run(["done", "--card", "MOX-1", "--blocked", "why"], asOther),
    ];
    for (const res of runs) {
      expect(res.code).toBe(1);
      expect(res.err).toMatch(new RegExp(`${other}.*(is unknown|is not a known session)`));
    }
    expect(t.calls("recordOutcome")).toHaveLength(0);
    expect(snapshot()).toEqual(before);
  });
});
