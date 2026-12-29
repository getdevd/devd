import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { HQ_SSH, HqWorld, homeWith, run, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_000_000;
const ENG = "eng:MOX-1";
type Path = "local" | "worker";

function world(path: Path, role = "engineer") {
  const clock = new FakeClock(START);
  const hq = new HqWorld(clock);
  if (role !== "engineer") {
    const db = new Database(join(hq.home, ".devd", "devd.db"));
    db.run("UPDATE sessions SET role = ?", [role]);
    db.close();
  }
  const home = path === "worker" ? homeWith({ hq: HQ_SSH }) : hq.home;
  const cli = (argv: readonly string[], env = { ...SESSION_ENV, DEVD_ROLE: role }) =>
    run(argv, { home, clock, env, ...(path === "worker" ? { transport: hq } : {}), stdin: "{}" });
  const row = () => hq.row();
  const ask = () =>
    hq.store((s) =>
      s.addMessage({ kind: "session-ask", type: "ask", from: ENG, to: "tl:devd", text: "q?" }),
    );
  const outcome = (kind: "card.done" | "card.blocked") =>
    hq.store((s) => s.appendEvent(kind, { session: SID, card: "MOX-1" }));
  const resume = () =>
    hq.store((s) => {
      s.recordSessionExit(SID, "stop");
      s.markSessionResumed(SID);
    });
  const take = () => hq.store((s) => s.takeNudge(SID, [ENG], 2));
  return { clock, hq, cli, row, ask, outcome, resume, take };
}

describe.each<Path>(["local", "worker"])("the Stop hook, %s path", (path) => {
  test("marks idle without consuming a nudge or delivering a pending message", async () => {
    const w = world(path);
    const id = w.hq.tell("pending at stop");
    w.hq.store((s) => s.setBlocksInRow(SID, 3));
    const stop = await w.cli(["hook", "Stop"]);
    expect(stop.code).toBe(0);
    expect(stop.out).toBe("");
    expect(w.row()).toMatchObject({ idle_since: START, blocks_in_row: 3, nudges_in_attempt: 0 });
    expect(w.hq.store((s) => s.getMessage(id)?.acked_at)).toBeNull();
    const inbox = await w.cli(["inbox", "--peek"]);
    expect(inbox.code).toBe(0);
    expect(inbox.out).toContain("pending at stop");
    expect(w.hq.store((s) => s.getMessage(id)?.acked_at)).toBeNull();
    expect((await w.cli(["ack", String(id)])).code).toBe(0);
    expect((await w.cli(["inbox", "--peek"])).out).not.toContain("pending at stop");
  });

  test("a bad secret cannot mark the session idle or read its message", async () => {
    const w = world(path);
    w.hq.tell("private");
    const bad = { ...SESSION_ENV, DEVD_SESSION_SECRET: "wrong" };
    await w.cli(["hook", "Stop"], bad);
    expect(w.row()?.idle_since).toBeNull();
    const inbox = await w.cli(["inbox", "--peek"], bad);
    expect(inbox.code).not.toBe(0);
    expect(inbox.out).not.toContain("private");
  });
});

describe("nudge store safety", () => {
  test("takes at most two, clears idle, and resets on resume", () => {
    const w = world("local");
    w.hq.store((s) => s.setIdleSince(SID, 5));
    expect(w.take()).toBe(true);
    expect(w.row()).toMatchObject({ nudges_in_attempt: 1, blocks_in_row: 1, idle_since: null });
    expect(w.take()).toBe(true);
    expect(w.take()).toBe(false);
    expect(w.row()?.nudges_in_attempt).toBe(2);
    w.resume();
    expect(w.row()?.nudges_in_attempt).toBe(0);
    expect(w.take()).toBe(true);
  });

  test.each<"card.done" | "card.blocked">(["card.done", "card.blocked"])(
    "%s prevents a nudge only in the current attempt",
    (kind) => {
      const w = world("local");
      w.outcome(kind);
      expect(w.take()).toBe(false);
      w.resume();
      expect(w.take()).toBe(true);
    },
  );

  test("an unanswered ask or pending message prevents a nudge", () => {
    const w = world("local");
    const a = w.ask();
    const b = w.ask();
    // A reply to `b` from anyone answers it. A later message from the recipient would answer both.
    w.hq.store((s) => s.answerMessage(b, "em", "answer"));
    expect(w.hq.store((s) => s.unansweredAsksFrom([ENG]).map((m) => m.id))).toEqual([a]);
    expect(w.take()).toBe(false);
    const pending = world("local");
    pending.hq.tell("pending");
    expect(pending.take()).toBe(false);
  });

  test.each(["tl", "em", "groomer"])("role %s cannot take a nudge", (role) => {
    const w = world("local", role);
    expect(w.take()).toBe(false);
    expect(w.row()?.nudges_in_attempt).toBe(0);
  });

  test("five connections that all read before any writes take exactly two nudges", () => {
    const w = world("local");
    w.hq.store((s) => s.setIdleSince(SID, 5));
    const path = join(w.hq.home, ".devd", "devd.db");
    const stores = Array.from({ length: 5 }, () => {
      const opened = Store.open(path, w.clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      return opened.value;
    });
    expect(typeof stores[0]?.takeNudge).toBe("function");
    const results: boolean[] = [];
    let readsBeforeWrites = 0;
    // The call at depth i reads, then runs the calls after it to the end, then takes its lock.
    const call = (i: number): boolean => {
      const store = stores[i];
      if (store === undefined) return false;
      return store.takeNudge(SID, [ENG], 2, () => {
        readsBeforeWrites += 1;
        results.push(call(i + 1));
      });
    };
    results.push(call(0));
    for (const s of stores) s.close();
    expect(readsBeforeWrites).toBe(5);
    expect(results.filter(Boolean)).toHaveLength(2);
    expect(w.row()).toMatchObject({ nudges_in_attempt: 2, blocks_in_row: 2, idle_since: null });
  });
});

describe("unansweredAsksFrom", () => {
  test("a reply from the recipient or auto:<recipient> clears the ask; another sender does not", () => {
    const w = world("local");
    w.hq.store((s) => {
      expect(typeof s.unansweredAsksFrom).toBe("function");
      const a = s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: ENG,
        to: "tl:devd",
        text: "q",
      });
      s.addMessage({
        kind: "session-answer",
        type: "message",
        from: ENG,
        to: "tl:devd",
        text: "me",
        reply_to: a,
      });
      expect(s.unansweredAsksFrom([ENG]).map((m) => m.id)).toEqual([a]);
      s.addMessage({
        kind: "session-answer",
        type: "message",
        from: "tl:devd",
        to: ENG,
        text: "a",
        reply_to: a,
      });
      expect(s.unansweredAsksFrom([ENG])).toEqual([]);
      const b = s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: ENG,
        to: "tl:devd",
        text: "q2",
      });
      s.addMessage({
        kind: "session-answer",
        type: "message",
        from: "auto:tl:devd",
        to: ENG,
        text: "a",
        reply_to: b,
      });
      expect(s.unansweredAsksFrom([ENG])).toEqual([]);
    });
  });

  test("the column is 0 at spawn", () => {
    expect(world("local").row()?.nudges_in_attempt).toBe(0);
  });

  test("the migration adds the column with 0 for an existing row", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path);
    for (const m of MIGRATIONS.filter((m) => m.version <= 24)) db.run(m.sql);
    db.run("PRAGMA user_version = 24");
    db.run(
      `INSERT INTO sessions (session_id, name, role, machine, runtime, handle, cwd, status, started_at)
       VALUES ('old', 'em', 'em', 'hq', 'fake', 'h', '/w', 'running', 5)`,
    );
    db.close();
    const opened = Store.open(path, new FakeClock(9_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    expect(opened.value.getSession("old")?.nudges_in_attempt).toBe(0);
    opened.value.close();
  });
});
