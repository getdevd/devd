import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import type { HqWorld } from "../../helpers/hq-world.ts";

/** The helpers and the ops are loaded inside each test, so a base without them fails by assertion. */
async function newWorld() {
  const w = await import("../../helpers/hq-world.ts").catch(() => null);
  const call = await import("../../../src/cli/hq-call.ts").catch(() => null);
  const ops = await import("../../../src/cli/hq-ops.ts").catch(() => null);
  expect(w).not.toBeNull();
  expect(call?.hqStore).toBeDefined();
  expect(ops?.HQ_OPS).toBeDefined();
  if (w === null || call === null || ops === null) throw new Error("the HQ helpers are missing");
  const hq = new w.HqWorld(new FakeClock(1_000));
  return { w, hq, hqStore: call.hqStore, HQ_OPS: ops.HQ_OPS };
}

const outcome = (sid: string | null, over: Record<string, unknown> = {}) => ({
  outcome_id: "o1",
  card: "MOX-1",
  session_id: sid,
  attempt: sid === null ? null : 0,
  form: "done",
  reason: "done",
  data: sid === null ? { card: "MOX-1" } : { card: "MOX-1", session: sid },
  ...over,
});

/** Every row of the four tables the outcome touches. */
function tables(home: string) {
  const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
  try {
    const all = (t: string) => db.query(`SELECT * FROM ${t}`).all();
    return ["events", "outcomes", "sessions", "messages"].map(all);
  } finally {
    db.close();
  }
}

const kinds = (hq: InstanceType<typeof HqWorld>, kind: string) =>
  hq.store((s) => s.listEvents().filter((e) => e.kind === kind).length);

describe("HQ ops recordOutcome and sessionAttempt", () => {
  test("both ops are idempotent", async () => {
    const { HQ_OPS } = await newWorld();
    expect(HQ_OPS.recordOutcome?.idempotent).toBe(true);
    expect(HQ_OPS.sessionAttempt?.idempotent).toBe(true);
  });

  const good = (sid: string): Record<string, unknown> => ({ ...outcome(sid) });
  const BAD: [string, (sid: string) => Record<string, unknown>][] = [
    ["an unknown key", (s) => ({ ...good(s), extra: 1 })],
    ["outcome_id as a number", (s) => ({ ...good(s), outcome_id: 5 })],
    ["card as a number", (s) => ({ ...good(s), card: 5 })],
    ["session_id as a number", (s) => ({ ...good(s), session_id: 5 })],
    ["form as a number", (s) => ({ ...good(s), form: 5 })],
    ["reason as a number", (s) => ({ ...good(s), reason: 5 })],
    ["attempt as a string", (s) => ({ ...good(s), attempt: "0" })],
    ["data as a string", (s) => ({ ...good(s), data: "x" })],
    ["data as an array", (s) => ({ ...good(s), data: [] })],
    ["an empty outcome_id", (s) => ({ ...good(s), outcome_id: "" })],
    ["form stuck", (s) => ({ ...good(s), form: "stuck" })],
    ["reason stuck", (s) => ({ ...good(s), reason: "stuck" })],
    ["a fractional attempt", (s) => ({ ...good(s), attempt: 1.5 })],
    ["a negative attempt", (s) => ({ ...good(s), attempt: -1 })],
    ["an empty card", (s) => ({ ...good(s), card: "" })],
    ["an empty session_id", (s) => ({ ...good(s), session_id: "" })],
    ["session_id set, attempt null", (s) => ({ ...good(s), attempt: null })],
    ["attempt set, session_id null", (s) => ({ ...good(s), session_id: null })],
    ...["outcome_id", "card", "session_id", "attempt", "form", "reason", "data"].map(
      (k): [string, (sid: string) => Record<string, unknown>] => [
        `${k} missing`,
        (s) => {
          const { [k]: _gone, ...rest } = good(s);
          return rest;
        },
      ],
    ),
  ];
  for (const [name, make] of BAD) {
    test(`bad input (${name}) exits 2 and changes no table`, async () => {
      const { w, hq } = await newWorld();
      const before = tables(hq.home);
      const res = await w.run(["hq-store", "recordOutcome", JSON.stringify(make(w.SID))], {
        home: hq.home,
        clock: hq.clock,
        env: w.SESSION_ENV,
      });
      expect(res.code).toBe(2);
      expect(res.err).toContain("bad input for recordOutcome");
      expect(tables(hq.home)).toEqual(before);
    });
  }

  const through = async (
    w: Awaited<ReturnType<typeof newWorld>>["w"],
    hq: Awaited<ReturnType<typeof newWorld>>["hq"],
    input: unknown,
  ) =>
    w.run(["hq-store", "recordOutcome", JSON.stringify(input)], {
      home: hq.home,
      clock: hq.clock,
      env: w.SESSION_ENV,
    });

  test("a refusal of the store prints ok:false and exits 0", async () => {
    const { w, hq } = await newWorld();
    const res = await through(w, hq, { ...outcome(w.SID), reason: "blocked" });
    expect(res.code).toBe(0);
    expect(res.out).toContain('"ok":false');
  });

  test("a done call stores one card.done, and a repeat returns the same event", async () => {
    const { w, hq } = await newWorld();
    const first = await through(w, hq, outcome(w.SID));
    expect(first.code).toBe(0);
    expect(first.out).toContain('"ok":true');
    const id = JSON.parse(first.out).value.event_id;
    expect(first.out).toBe(`{"ok":true,"value":{"event_id":${id},"repeated":false}}\n`);
    expect(kinds(hq, "card.done")).toBe(1);
    const again = await through(w, hq, outcome(w.SID));
    expect(again.out).toBe(`{"ok":true,"value":{"event_id":${id},"repeated":true}}\n`);
    expect(kinds(hq, "card.done")).toBe(1);
  });

  test("a blocked call stores one card.blocked and no card.done", async () => {
    const { w, hq } = await newWorld();
    const res = await through(w, hq, outcome(w.SID, { form: "blocked", reason: "blocked" }));
    expect(res.out).toContain('"ok":true');
    expect(kinds(hq, "card.blocked")).toBe(1);
    expect(kinds(hq, "card.done")).toBe(0);
  });

  test("a call with no session stores one event", async () => {
    const { w, hq } = await newWorld();
    const res = await through(w, hq, outcome(null));
    expect(res.out).toContain('"ok":true');
    expect(kinds(hq, "card.done")).toBe(1);
  });

  test("a lost reply is retried once and HQ records one outcome", async () => {
    const { w, hq, hqStore, HQ_OPS } = await newWorld();
    let lost = 1;
    hq.loseReplyIf = () => (lost-- > 0 ? { kind: "unreachable", detail: "lost" } : null);
    const start = hq.clock.now();
    const input = outcome(w.SID);
    const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "recordOutcome", input);
    expect(res.ok).toBe(true);
    expect(HQ_OPS.recordOutcome).toBeDefined();
    const sent = hq.calls.filter((c) => c.argv.includes("recordOutcome"));
    expect(sent).toHaveLength(2);
    expect(sent[0]?.argv).toEqual(sent[1]?.argv);
    expect(kinds(hq, "card.done")).toBe(1);
    expect(kinds(hq, "session.exit")).toBe(1);
    expect(hq.replies).toHaveLength(2);
    expect(hq.replies.every((r) => r.includes('"ok":true'))).toBe(true);
    const ids = hq.replies.map((r) => JSON.parse(r).value.event_id);
    expect(Number.isInteger(ids[0])).toBe(true);
    expect(ids[0]).toBe(ids[1]);
    expect(hq.clock.now() - start).toBe(2_000);
  });

  describe("sessionAttempt", () => {
    const attempt = (
      w: Awaited<ReturnType<typeof newWorld>>["w"],
      hq: InstanceType<typeof HqWorld>,
      sid: string,
    ) =>
      w.run(["hq-store", "sessionAttempt", JSON.stringify({ session_id: sid })], {
        home: hq.home,
        clock: hq.clock,
        env: w.SESSION_ENV,
      });

    test("is 0 for a new session and the latest resume event id after resumes", async () => {
      const { w, hq } = await newWorld();
      expect((await attempt(w, hq, w.SID)).out).toBe('{"ok":true,"value":{"attempt":0}}\n');
      const ids = hq.store((s) => {
        const out: number[] = [];
        for (let i = 0; i < 2; i++) {
          s.recordSessionExit(w.SID, "blocked");
          s.markSessionResumed(w.SID);
          out.push(
            s
              .listEvents()
              .filter((e) => e.kind === "session.resume")
              .at(-1)?.id ?? -1,
          );
        }
        return out;
      });
      expect(ids[0]).not.toBe(ids[1]);
      const res = await attempt(w, hq, w.SID);
      expect(res.out).toContain('"ok":true');
      expect(JSON.parse(res.out).value.attempt).toBe(ids[1]);
    });

    test("an unknown session prints ok:false", async () => {
      const { w, hq } = await newWorld();
      const res = await attempt(w, hq, "nope");
      expect(res.code).toBe(0);
      expect(res.out).toContain('"ok":false');
    });

    test("a lost first reply is retried and returns the same attempt", async () => {
      const { w, hq, hqStore } = await newWorld();
      let lost = 1;
      hq.loseReplyIf = () => (lost-- > 0 ? { kind: "unreachable", detail: "lost" } : null);
      const res = await hqStore(w.workerCall(hq), hq.clock, w.TEST_HQ_OPS, "sessionAttempt", {
        session_id: w.SID,
      });
      expect(res).toEqual({ ok: true, value: { attempt: 0 } });
      expect(hq.calls).toHaveLength(2);
    });
  });
});

/** Holds one lock file of HQ: `spawn.lock` by default, as a long tick pass or session refresh does. */
async function holdSessionsLock(hq: InstanceType<typeof HqWorld>, file = "spawn.lock") {
  const dir = join(hq.home, ".devd", "locks");
  mkdirSync(dir, { recursive: true });
  const held = await acquireLock(join(dir, file), { timeoutMs: 0 }, { clock: hq.clock });
  if (!held.ok) throw new Error("test lock unavailable");
  return held.value;
}

describe("HQ session-ending writes and their locks", () => {
  test("recordSessionExit cannot mutate through a held session lock", async () => {
    const { w, hq } = await newWorld();
    const held = await holdSessionsLock(hq);
    const input = { session_id: w.SID, reason: "stop" };
    const before = tables(hq.home);
    const started = hq.clock.now();
    try {
      const reply = await w.run(["hq-store", "recordSessionExit", JSON.stringify(input)], {
        home: hq.home,
        clock: hq.clock,
        env: w.SESSION_ENV,
      });
      expect(reply.code).toBe(0);
      expect(reply.out).toContain('"ok":false');
      expect(reply.out).toContain("gave up after 20000 ms");
      expect(hq.clock.now() - started).toBe(20_000);
      expect(tables(hq.home)).toEqual(before);
    } finally {
      held.release();
    }
    const retry = await w.run(["hq-store", "recordSessionExit", JSON.stringify(input)], {
      home: hq.home,
      clock: hq.clock,
      env: w.SESSION_ENV,
    });
    expect(retry.out).toContain('"ok":true');
  });

  test("a done outcome is stored at once through a held session lock, and once", async () => {
    const { w, hq } = await newWorld();
    const held = await holdSessionsLock(hq);
    try {
      const started = hq.clock.now();
      const reply = await w.run(["hq-store", "recordOutcome", JSON.stringify(outcome(w.SID))], {
        home: hq.home,
        clock: hq.clock,
        env: w.SESSION_ENV,
      });
      expect(reply.code).toBe(0);
      expect(reply.out).toContain('"ok":true');
      expect(hq.clock.now() - started).toBe(0);
      expect(kinds(hq, "card.done")).toBe(1);
      expect(tables(hq.home)[1]).toHaveLength(1);
      expect(hq.row()?.status).toBe("gone");
      expect(hq.row()?.exit_reason).toBe("done");
      const again = await w.run(["hq-store", "recordOutcome", JSON.stringify(outcome(w.SID))], {
        home: hq.home,
        clock: hq.clock,
        env: w.SESSION_ENV,
      });
      expect(again.out).toContain('"repeated":true');
      expect(hq.clock.now() - started).toBe(0);
      expect(kinds(hq, "card.done")).toBe(1);
      expect(tables(hq.home)[1]).toHaveLength(1);
    } finally {
      held.release();
    }
  });

  test("an outcome waits for the lock of its card only, as a resume on that card holds it", async () => {
    const { w, hq } = await newWorld();
    const held = await holdSessionsLock(hq, "card-MOX-1.lock");
    const send = (input: object) =>
      w.run(["hq-store", "recordOutcome", JSON.stringify(input)], {
        home: hq.home,
        clock: hq.clock,
        env: w.SESSION_ENV,
      });
    let started = hq.clock.now();
    try {
      const before = tables(hq.home);
      const reply = await send(outcome(w.SID));
      expect(reply.out).toContain('"ok":false');
      expect(reply.out).toContain("gave up after 20000 ms");
      expect(hq.clock.now() - started).toBe(20_000);
      expect(tables(hq.home)).toEqual(before);
      // Another card is not held: its outcome is stored at once.
      started = hq.clock.now();
      const other = await w.run(
        [
          "hq-store",
          "recordOutcome",
          JSON.stringify(
            outcome(null, { outcome_id: "o2", card: "MOX-2", data: { card: "MOX-2" } }),
          ),
        ],
        { home: hq.home, clock: hq.clock, env: {} },
      );
      expect(other.out).toContain('"ok":true');
      expect(hq.clock.now() - started).toBe(0);
    } finally {
      held.release();
    }
    const retry = await send(outcome(w.SID));
    expect(retry.out).toContain('"ok":true');
    expect(kinds(hq, "card.done")).toBe(2);
    expect(hq.row()?.exit_reason).toBe("done");
  });

  test("an outcome for a TL session is refused and leaves the TL row as it was", async () => {
    const { w, hq } = await newWorld();
    const TL = "00000000-0000-4000-8000-0000000000aa";
    hq.store((s) =>
      s.insertSession({
        session_id: TL,
        name: "tl:devd",
        role: "tl",
        card_id: "MOX-1",
        project: "devd",
        machine: "w1",
        runtime: "claude",
        handle: TL,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    const held = await holdSessionsLock(hq);
    try {
      const input = outcome(TL, { data: { card: "MOX-1", session: TL } });
      const before = tables(hq.home);
      const reply = await w.run(["hq-store", "recordOutcome", JSON.stringify(input)], {
        home: hq.home,
        clock: hq.clock,
        env: w.SESSION_ENV,
      });
      expect(reply.code).toBe(0);
      expect(reply.out).toContain('"ok":false');
      expect(reply.out).toContain("is not an engineer");
      expect(tables(hq.home)).toEqual(before);
      expect(hq.store((s) => s.getSession(TL)?.status)).toBe("running");
    } finally {
      held.release();
    }
  });

  test("the exit lock wait leaves 10 s of one HQ call for the ssh and the write", async () => {
    const store = await import("../../../src/cli/hq-store.ts");
    const call = await import("../../../src/cli/hq-call.ts");
    expect(call.HQ_STORE_MS - store.OUTCOME_LOCK_WAIT_MS).toBeGreaterThanOrEqual(10_000);
  });
});
