/** The tick audit reads each Engineer, TL and EM pane in code and wakes the owner of a finding. */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import type { AuditCtx, Bound, FindingKind } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { alarmLines, failingSends } from "../../helpers/alarm-messages.ts";
import { auditBoard } from "../../helpers/audit-board.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

/** Loads the audit inside the test, so a base without it fails by assertion. */
async function audit() {
  const mod = await import("../../../src/tick/audit.ts").catch(() => null);
  expect(mod?.runAudit).toBeDefined();
  if (mod === null) throw new Error("no audit module");
  return mod;
}

const START = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const EM = "00000000-0000-4000-8000-0000000000b1";
const GROOMER = "00000000-0000-4000-8000-0000000000c1";
const ENGINEER_PANE = "line a\nline b\n";

function world(dbPath = join(tempDir(), "d.db")) {
  const clock = new FakeClock(START);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  /** The pane text of each session id; a missing entry is a failed read. */
  const panes = new Map<string, string>();
  /** The ids of the sessions read, and the state of the read deadline. */
  const reads: string[] = [];
  const hung = new Set<string>();
  const deadline = { late: false };
  class PaneRunner extends StubRunner {
    override async pane(ref?: SessionRef): Promise<Result<string, SessionError>> {
      reads.push(ref?.sessionId ?? "");
      if (hung.has(ref?.sessionId ?? "")) {
        deadline.late = true;
        return new Promise(() => {});
      }
      const text = panes.get(ref?.sessionId ?? "");
      return text === undefined ? err({ kind: "start-failed", detail: "no pane" }) : ok(text);
    }
  }
  const runner = new PaneRunner();
  /** Each wake as `<address>|<text>`. */
  const sent = alarmLines(() => store, "audit-");
  const failure = { on: false };
  const fail = {
    get send() {
      return failure.on;
    },
    set send(on: boolean) {
      failure.on = on;
    },
  };
  const board = auditBoard(store);
  const ctxWith = (tell: AuditCtx["tell"]): AuditCtx => ({
    store: failingSends(store, failure),
    env: board.env,
    tracker: board.factory,
    config: Config.parse({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r/o/p", connection: "c" } },
      // These tests are about the code checks; triage has its own file.
      tick: { auto_spawn: true, triage: { daily_cap: 0 } },
    }),
    life: { clock, runner, store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell,
  });
  const ctx = ctxWith(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  // The unit tier has no timers: a read of a hung pane runs out of time at once.
  const bound: Bound = async (work) => {
    if (deadline.late) {
      deadline.late = false;
      return { done: false };
    }
    return { done: true, value: await work };
  };
  const session = (
    id: string,
    role: "engineer" | "tl" | "em" | "groomer",
    card: string | null = null,
    engineerProject: string | null = null,
  ) => {
    store.insertSession({
      session_id: id,
      name: { engineer: `eng:${card}`, tl: "tl:p", em: "em", groomer: "groomer" }[role],
      role,
      card_id: card,
      // An Engineer with no project keeps its findings as messages (a finding of a card with a
      // known project is a blocker and sends none).
      project: role === "engineer" ? engineerProject : role === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
    panes.set(id, ENGINEER_PANE);
  };
  const todo = () => {
    board.put("A-1");
    board.stored("A-1");
  };
  const block = () => {
    store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "why" });
    store.recordSessionExit(ENG, null);
  };
  return {
    store,
    ctx,
    ctxWith,
    hung,
    reads,
    bound,
    sent,
    fail,
    panes,
    session,
    todo,
    block,
    clock,
    advance: (ms: number) => clock.advance(ms),
  };
}

type W = ReturnType<typeof world>;

/** Passes the audit and returns the findings. */
async function pass(w: W) {
  const { runAudit } = await audit();
  const found = await runAudit(w.ctx, w.bound);
  expect(Array.isArray(found)).toBe(true);
  return found;
}

/** The findings of one kind. */
const only = <T extends { kind: string }>(found: T[], kind: string): T[] =>
  found.filter((f) => f.kind === kind);

/** A world with a stalled Engineer: first read, then 10 minutes with the same pane. */
async function stalledEngineer(): Promise<W> {
  const w = world();
  w.session(ENG, "engineer", "A-1");
  await pass(w);
  w.advance(10 * MIN);
  return w;
}

/** A world with a blocked Engineer and no open ask: its finding is due at 30 minutes. */
async function blockedEngineer(): Promise<W> {
  const w = world();
  w.session(ENG, "engineer", "A-1");
  w.block();
  w.advance(30 * MIN);
  return w;
}

describe("the four checks", () => {
  test("a ready card with no Engineer for 10 minutes is a card finding for the TL", async () => {
    const w = world();
    w.session(TL, "tl");
    w.todo();
    expect(await pass(w)).toEqual([]);
    w.advance(10 * MIN);
    expect(only(await pass(w), "ready-no-engineer")).toEqual([
      {
        key: "ready-no-engineer:A-1",
        kind: "ready-no-engineer",
        session: null,
        card: "A-1",
        owner: "tl:p",
        projects: ["p"],
        also: ["em"],
      },
    ]);
  });

  test("a block with no ask for 30 minutes is a finding for the blocked session", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(ENG, "engineer", "A-1", "p");
    w.block();
    w.advance(30 * MIN);
    expect(only(await pass(w), "blocked-no-ask")).toEqual([
      {
        key: `blocked-no-ask:${ENG}`,
        kind: "blocked-no-ask",
        session: ENG,
        card: "A-1",
        owner: "tl:p",
      },
    ]);
  });

  test("a message unacked for 30 minutes is a finding for the addressed session", async () => {
    const w = world();
    w.session(EM, "em");
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "em", text: "x" });
    w.advance(30 * MIN);
    expect(await pass(w)).toEqual([
      {
        key: `stale-message:${EM}`,
        kind: "stale-message",
        session: EM,
        card: null,
        owner: "owner",
      },
    ]);
  });

  test("a pane unchanged for 10 minutes with no tool line is no finding", async () => {
    const w = await stalledEngineer();
    expect(await pass(w)).toEqual([]);
    expect(w.sent).toEqual([]);
  });

  test("a session that is not running has no finding", async () => {
    const w = await stalledEngineer();
    w.store.recordSessionExit(ENG, "stop");
    expect(await pass(w)).toEqual([]);
  });

  test("a running session of another role keeps no pane record", async () => {
    const w = world();
    w.session(GROOMER, "groomer");
    await pass(w);
    w.advance(60 * MIN);
    expect(await pass(w)).toEqual([]);
    expect(w.store.auditStall(GROOMER)).toBeNull();
  });

  test("a finding for a session that is not running names the check and no pane", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    w.block();
    w.advance(30 * MIN);
    await pass(w);
    expect(w.sent[0]).toContain("blocked-no-ask");
    expect(w.sent[0]).not.toContain("line b");
    expect(w.store.auditSent(`blocked-no-ask:${ENG}`)?.sentHash).toBe("why");
  });
});

describe("the pane record", () => {
  test("the first observation stores the hash and the time and finds nothing", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    expect(await pass(w)).toEqual([]);
    const rec = w.store.auditStall(ENG);
    expect(rec?.since).toBe(START);
    expect(rec?.paneHash).toHaveLength(64);
  });

  test("a still pane is no finding at any age", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    await pass(w);
    w.advance(10 * MIN - 1);
    expect(await pass(w)).toEqual([]);
    w.advance(5 * 60 * MIN);
    expect(await pass(w)).toEqual([]);
    expect(w.store.auditStall(ENG)?.since).toBe(START);
  });

  test("a changed hash restarts the stored time", async () => {
    const w = await stalledEngineer();
    w.panes.set(ENG, "new text\n");
    expect(await pass(w)).toEqual([]);
    expect(w.store.auditStall(ENG)?.since).toBe(w.clock.now());
  });

  test("a changed pane with esc to interrupt in the last 6 lines sets the busy time", async () => {
    const w = await stalledEngineer();
    w.panes.set(ENG, "a\nb\nc\nd\ne\nesc to interrupt\n");
    expect(await pass(w)).toEqual([]);
    expect(w.store.auditStall(ENG)?.busyAt).toBe(w.clock.now());
    w.advance(9 * MIN);
    expect(await pass(w)).toEqual([]);
    expect(w.store.auditStall(ENG)?.since).toBe(w.clock.now() - 9 * MIN);
    expect(w.store.auditStall(ENG)?.busyAt).toBe(w.clock.now());
  });

  test("esc to interrupt above the last 6 lines sets no busy time", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    w.panes.set(ENG, "esc to interrupt\n1\n2\n3\n4\n5\n6\n");
    await pass(w);
    w.advance(10 * MIN);
    expect(await pass(w)).toEqual([]);
    expect(w.store.auditStall(ENG)?.busyAt).toBeNull();
  });

  test("a failed read pauses the timer, finds nothing and records one event per session", async () => {
    const w = await stalledEngineer();
    w.panes.delete(ENG);
    expect(await pass(w)).toEqual([]);
    expect(await pass(w)).toEqual([]);
    expect(w.store.eventsOfKind("audit.pane-failed")).toHaveLength(1);
    expect(w.store.auditStall(ENG)?.since).toBe(START);
    w.panes.set(ENG, ENGINEER_PANE);
    expect(await pass(w)).toEqual([]);
    expect(w.store.auditStall(ENG)?.readFailed).toBe(false);
    w.panes.delete(ENG);
    await pass(w);
    expect(w.store.eventsOfKind("audit.pane-failed")).toHaveLength(2);
  });
});

describe("pane reads", () => {
  test("a read that does not answer in time is a failed read", async () => {
    const w = await stalledEngineer();
    w.hung.add(ENG);
    expect(await pass(w)).toEqual([]);
    expect(w.store.eventsOfKind("audit.pane-failed")).toHaveLength(1);
    expect(w.store.auditStall(ENG)?.since).toBe(START);
  });

  test("a pane that cannot be read does not stop the reads of other sessions", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    w.session(TL, "tl");
    w.panes.delete(ENG);
    w.reads.length = 0;
    await pass(w);
    expect(w.reads).toEqual([ENG, TL]);
    expect(w.store.auditStall(TL)?.readFailed).toBe(false);
  });

  test("a block finding is sent when its pane is unreadable, keyed by the block reason", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    w.block();
    w.panes.delete(ENG);
    w.advance(30 * MIN);
    await pass(w);
    expect(w.store.auditSent(`blocked-no-ask:${ENG}`)?.sentHash).toBe("why");
  });
});

describe("routing", () => {
  test("an Engineer's finding of a known project is the blocker of its TL, with no message", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1", "p");
    w.block();
    w.advance(30 * MIN);
    w.session(TL, "tl");
    await pass(w);
    expect(w.sent.filter((t) => t.includes("blocked-no-ask"))).toEqual([]);
    expect(w.store.listBlockers().map((b) => b.owner)).toEqual(["tl:p"]);
  });

  test("an Engineer's finding goes to the EM when no TL runs", async () => {
    const w = await blockedEngineer();
    expect((await pass(w))[0]?.owner).toBe("em");
  });

  test("a card finding goes to the owner when no TL runs", async () => {
    const w = world();
    w.todo();
    await pass(w);
    w.advance(10 * MIN);
    expect((await pass(w))[0]?.owner).toBe("owner");
  });

  test("the message names the check and carries no pane line", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    const lines = Array.from({ length: 30 }, (_, i) => `row ${i}`);
    w.panes.set(ENG, `${lines.join("\n")}\n`);
    w.block();
    w.advance(30 * MIN);
    await pass(w);
    const text = w.sent[0] ?? "";
    expect(text).toContain("blocked-no-ask");
    expect(text).not.toContain("row 29");
  });

  test("the delivery stores the message for the EM, with its kind and one alarm event", async () => {
    const w = await blockedEngineer();
    const { runAudit } = await audit();
    await runAudit(w.ctx, w.bound);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.startsWith("em|")).toBe(true);
    const events = w.store.eventsOfKind("alarm.state");
    expect(events.map((e) => e.data.kind)).toEqual(["audit-blocked-no-ask"]);
  });
});

describe("one wake per finding key", () => {
  test("a finding already sent is not sent again while its hash is the same", async () => {
    const w = await blockedEngineer();
    await pass(w);
    await pass(w);
    w.advance(29 * MIN);
    await pass(w);
    expect(w.sent).toHaveLength(1);
  });

  test("a changed pane alone does not send again", async () => {
    const w = world();
    w.session(EM, "em");
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "em", text: "x" });
    w.advance(30 * MIN);
    await pass(w);
    w.panes.set(EM, "other\n");
    await pass(w);
    expect(w.sent).toHaveLength(1);
  });

  test("an unchanged finding is not sent again, at any age", async () => {
    const w = await blockedEngineer();
    await pass(w);
    w.advance(6 * 60 * MIN);
    await pass(w);
    w.advance(48 * 60 * MIN);
    await pass(w);
    // The stale-message finding for the alarm's own unacked message is another key.
    expect(w.sent.filter((line) => line.includes("audit: blocked-no-ask"))).toHaveLength(1);
  });

  /**
   * An Engineer blocked at the start, passed every 5 minutes for 7 hours; `at` runs once at its
   * minute. Returns the minutes at which a `blocked-no-ask` message went out.
   */
  const blockedFor7h = async (at: Record<number, (w: W) => void> = {}) => {
    const w = world();
    w.session(TL, "tl");
    w.session(ENG, "engineer", "A-1");
    w.block();
    const minutes: number[] = [];
    const count = () => w.sent.filter((s) => s.includes("blocked-no-ask")).length;
    for (let m = 5; m <= 7 * 60; m += 5) {
      w.advance(5 * MIN);
      at[m]?.(w);
      const before = count();
      await pass(w);
      if (count() > before) minutes.push(m);
    }
    return { w, minutes };
  };

  test("a block with no ask is sent at 30 minutes and not again while its reason is the same", async () => {
    const { w, minutes } = await blockedFor7h();
    expect(minutes).toEqual([30]);
    expect(w.sent.filter((s) => s.startsWith("em|") && s.includes("blocked-no-ask"))).toHaveLength(
      1,
    );
  });

  test("a new block reason is sent at once, in addition to the 30 minute message", async () => {
    const { w, minutes } = await blockedFor7h({
      120: (w) =>
        w.store.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "other" }),
    });
    expect(minutes).toEqual([30, 120]);
    expect(w.store.auditSent(`blocked-no-ask:${ENG}`)?.sentHash).toBe("other");
  });

  test("no audit text holds a pane frame line", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(EM, "em");
    w.session(ENG, "engineer", "A-1");
    const frame = "────────\n❯ prompt\n";
    for (const id of [TL, EM, ENG]) w.panes.set(id, frame);
    w.block();
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "em", text: "x" });
    await pass(w);
    w.advance(30 * MIN);
    w.panes.set(ENG, "────\n❯ idle\n");
    await pass(w);
    w.advance(10 * MIN);
    await pass(w);
    const kinds = new Set(w.sent.map((t) => /devd audit: ([a-z-]+)/.exec(t)?.[1]));
    expect(kinds.has("blocked-no-ask")).toBe(true);
    expect(kinds.has("stale-message")).toBe(true);
    // The ready card is a finding only while no Engineer runs, so it has its own world.
    const r = world();
    r.todo();
    await pass(r);
    r.advance(10 * MIN);
    await pass(r);
    // The ready card of a known project is a blocker of its TL, not a message.
    expect(r.store.listBlockers().some((b) => b.detail.includes("ready-no-engineer"))).toBe(true);
    for (const t of [...w.sent, ...r.sent]) {
      expect(t).not.toContain("────");
      expect(t).not.toContain("❯");
    }
  });

  test("a failed delivery leaves the key unsent and the next pass retries", async () => {
    const w = await blockedEngineer();
    w.fail.send = true;
    await pass(w);
    expect(w.store.auditSent(`blocked-no-ask:${ENG}`)).toBeNull();
    w.fail.send = false;
    await pass(w);
    expect(w.sent).toHaveLength(1);
    expect(w.store.auditSent(`blocked-no-ask:${ENG}`)?.sentAt).toBe(w.clock.now());
  });

  test("different keys do not share state", async () => {
    const w = await blockedEngineer();
    w.session(EM, "em");
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "em", text: "x" });
    await pass(w);
    w.advance(30 * MIN);
    w.panes.set(ENG, "moved\n");
    await pass(w);
    const keys = w.sent.map((s) => s.split("|")[1]?.split(":")[0]);
    expect(keys.filter((k) => k === "devd audit")).toHaveLength(w.sent.length);
    expect(w.store.auditSent(`stale-message:${EM}`)).not.toBeNull();
  });

  test("a card finding uses the empty hash", async () => {
    const w = world();
    w.todo();
    await pass(w);
    w.advance(10 * MIN);
    await pass(w);
    expect(w.store.auditSent("ready-no-engineer:A-1")?.sentHash).toBe("");
  });

  test("a tick restart keeps the pane record and the sent record", async () => {
    const path = join(tempDir(), "d.db");
    const a = world(path);
    a.session(ENG, "engineer", "A-1");
    a.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "em", text: "x" });
    await pass(a);
    a.advance(30 * MIN);
    await pass(a);
    expect(a.sent).toHaveLength(1);
    a.store.close();
    const b = world(path);
    b.clock.advance(30 * MIN + MIN);
    b.panes.set(ENG, ENGINEER_PANE);
    await pass(b);
    // The sent record is kept: the restart sends nothing more.
    expect(b.sent).toHaveLength(1);
    expect(b.store.auditStall(ENG)?.since).toBe(START);
  });
});

describe("unanswered TL asks", () => {
  test("accepts both sender forms, preserves detail, and does not resend it", async () => {
    for (const from of ["tl:p", TL]) {
      const w = world();
      w.session(TL, "tl");
      const body = "abcdefghij".repeat(10);
      const id = w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from,
        to: "em",
        text: body,
        acked: true,
      });
      w.advance(6 * MIN);
      const first = only(await pass(w), "ask-unanswered");
      expect(first).toEqual([
        {
          key: `ask-unanswered:${id}`,
          kind: "ask-unanswered",
          session: null,
          card: null,
          owner: "owner",
          detail: `tl:p waits on ask ${id}: ${body.slice(0, 80)}`,
        },
      ]);
      w.advance(4 * MIN);
      const fresh = w.ctxWith(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
      const { runAudit } = await audit();
      await runAudit(fresh, w.bound);
      w.advance(19 * MIN);
      expect(only(await pass(w), "ask-unanswered")[0]?.detail).toBe(first[0]?.detail);
      w.advance(6 * MIN);
      await runAudit(fresh, w.bound);
      expect(w.sent.filter((s) => s.includes("ask-unanswered"))).toHaveLength(1);
    }
  });

  test("rejects young, answered, non-ask, and engineer messages", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(ENG, "engineer", "A-1");
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "em",
      text: "engineer",
    });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "tell",
    });
    for (const from of ["tl:p", TL]) {
      w.store.addMessage({ kind: "session-ask", type: "ask", from, to: "em", text: "answered" });
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "em",
        to: from,
        text: "reply",
      });
    }
    w.advance(6 * MIN);
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "young",
    });
    w.advance(4 * MIN);
    expect(only(await pass(w), "ask-unanswered")).toEqual([]);
  });

  test("an Engineer ask to a running TL is told to that TL after 5 minutes, and a reply ends it", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(ENG, "engineer", "A-1");
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: "tl:p",
      text: "which key?",
    });
    w.advance(4 * MIN);
    expect(only(await pass(w), "ask-unanswered")).toEqual([]);
    w.advance(2 * MIN);
    const found = only(await pass(w), "ask-unanswered");
    expect(found.map((f) => [f.key, f.owner])).toEqual([[`ask-unanswered:${id}`, "tl:p"]]);
    expect(found[0]?.detail).toContain(`ask ${id}`);
    expect(found[0]?.detail).toContain("which key?");
    const { runAudit } = await audit();
    await runAudit(w.ctx, w.bound);
    expect(
      w.sent.filter((s) => s.startsWith("tl:p|") && s.includes("ask-unanswered")),
    ).toHaveLength(1);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: ENG,
      text: "the plain key",
    });
    expect(only(await pass(w), "ask-unanswered")).toEqual([]);
  });

  test("an ask to a TL from an Engineer that exited while blocked still gives a finding, until 30 minutes", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(ENG, "engineer", "A-1");
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: "tl:p",
      text: "blocked",
    });
    w.store.recordSessionExit(ENG, null);
    w.advance(6 * MIN);
    expect(only(await pass(w), "ask-unanswered")).toHaveLength(1);
    w.advance(23 * MIN);
    expect(only(await pass(w), "ask-unanswered")).toHaveLength(1);
    w.advance(2 * MIN);
    expect(only(await pass(w), "ask-unanswered")).toEqual([]);
  });

  test("an ask to a TL with no running session gives no finding", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: "tl:p",
      text: "anyone?",
    });
    w.advance(6 * MIN);
    expect(only(await pass(w), "ask-unanswered")).toEqual([]);
  });

  test("a reply resolves an ask from a running TL session ID", async () => {
    const w = world();
    w.session(TL, "tl");
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: TL,
      to: "em",
      text: "question",
    });
    w.advance(6 * MIN);
    expect(only(await pass(w), "ask-unanswered").map((f) => f.key)).toEqual([
      `ask-unanswered:${id}`,
    ]);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: TL,
      text: "reply",
    });
    expect(only(await pass(w), "ask-unanswered")).toEqual([]);
  });

  test("rejects an ask from a stopped TL session", async () => {
    const w = world();
    w.session(TL, "tl");
    w.store.addMessage({ kind: "session-ask", type: "ask", from: TL, to: "em", text: "stopped" });
    w.store.recordSessionExit(TL, "stop");
    w.advance(6 * MIN);
    expect(only(await pass(w), "ask-unanswered")).toEqual([]);
  });

  test("separate TL asks produce separate keys and a reply stops future wakes", async () => {
    const w = world();
    const a = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "first",
    });
    const b = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:q",
      to: "em",
      text: "second",
    });
    w.advance(6 * MIN);
    expect(only(await pass(w), "ask-unanswered").map((f) => f.key)).toEqual([
      `ask-unanswered:${a}`,
      `ask-unanswered:${b}`,
    ]);
    w.advance(14 * MIN);
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "tl:p",
      text: "reply",
    });
    w.advance(17 * MIN);
    await pass(w);
    expect(w.sent.filter((s) => s.includes(`waits on ask ${a}:`))).toHaveLength(1);
  });

  test("the default delivery stores the detail once", async () => {
    const w = world();
    const id = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "question",
    });
    w.advance(6 * MIN);
    const { runAudit } = await audit();
    await runAudit(w.ctx, w.bound);
    await runAudit(w.ctx, w.bound);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain(`tl:p waits on ask ${id}: question`);
  });
});

test("all other finding kinds are sent once for a state, at any age", async () => {
  const { deliver } = await audit();
  expect(deliver).toBeDefined();
  if (deliver === undefined) throw new Error("audit delivery is missing");
  const kinds: FindingKind[] = ["ready-no-engineer", "blocked-no-ask", "stale-message", "triage"];
  for (const kind of kinds) {
    const w = world();
    const finding = { key: `${kind}:x`, kind, session: null, card: null, owner: "owner" };
    await deliver(w.ctx, finding);
    w.advance(31 * MIN);
    await deliver(w.ctx, finding);
    expect(w.sent).toHaveLength(1);
    w.advance(48 * 60 * MIN);
    await deliver(w.ctx, finding);
    expect(w.sent).toHaveLength(1);
  }
});

test("a running TL session ID produces an unanswered ask finding", async () => {
  const w = world();
  w.session(TL, "tl");
  const id = w.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: TL,
    to: "em",
    text: "session question",
    acked: true,
  });
  w.advance(6 * MIN);
  expect(only(await pass(w), "ask-unanswered")).toEqual([
    {
      key: `ask-unanswered:${id}`,
      kind: "ask-unanswered",
      session: null,
      card: null,
      owner: "owner",
      detail: `tl:p waits on ask ${id}: session question`,
    },
  ]);
});

test("each existing check is sent once through the audit, at any age", async () => {
  // A ready card of a known project is a blocker, which is never sent again: not listed here.
  for (const kind of ["blocked-no-ask", "stale-message"]) {
    const w = world();
    if (kind === "blocked-no-ask") {
      w.session(ENG, "engineer", "A-1");
      w.block();
      w.advance(30 * MIN);
    }
    if (kind === "stale-message") {
      w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: "em", text: "x" });
      w.advance(30 * MIN);
    }
    const count = () => w.sent.filter((text) => text.includes(`devd audit: ${kind}`)).length;
    expect(only(await pass(w), kind)).toHaveLength(1);
    expect(count()).toBe(1);
    w.advance(31 * MIN);
    expect(only(await pass(w), kind)).toHaveLength(1);
    expect(count()).toBe(1);
    w.advance(330 * MIN);
    expect(only(await pass(w), kind)).toHaveLength(1);
    expect(count()).toBe(1);
  }
  // The triage resend is tested through `deliver` in the triage tests.
});

describe("a still pane at its prompt", () => {
  const BUSY = "a\nb\nc\nd\ne\nesc to interrupt\n";
  const QUIET = "done\n> \n";
  /** Moves the fake clock to START plus `ms`. */
  const to = (w: W, ms: number) => w.clock.advance(START + ms - w.clock.now());

  async function quietRun(idle: number | null) {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    w.session(TL, "tl");
    w.session(EM, "em");
    w.store.addMessage({ kind: "session-tell", type: "message", from: "x", to: ENG, text: "x" });
    if (idle !== null) for (const id of [ENG, TL, EM]) w.store.setIdleSince(id, idle);
    for (let m = 0; m <= 30; m += 5) {
      to(w, m * MIN);
      for (const id of [ENG, TL, EM]) w.panes.set(id, QUIET);
      expect(await pass(w)).toEqual([]);
    }
    expect(w.sent).toEqual([]);
  }

  test("no turn end, a turn end and a pending message give no finding and no message", async () => {
    await quietRun(START);
    await quietRun(null);
  });

  test("a failed read keeps busy_at and the stored time is that of the last change", async () => {
    const w = world();
    w.session(ENG, "engineer", "A-1");
    for (let m = 0; m <= 30; m += 5) {
      to(w, m * MIN);
      if (m === 10) w.panes.delete(ENG);
      else w.panes.set(ENG, m === 5 ? BUSY : QUIET);
      expect(await pass(w)).toEqual([]);
      if (m === 10) expect(w.store.auditStall(ENG)?.busyAt).toBe(START + 5 * MIN);
    }
    expect(w.store.auditStall(ENG)?.busyAt).toBe(START + 5 * MIN);
    expect(w.store.auditStall(ENG)?.since).toBe(START + 15 * MIN);
  });
});
