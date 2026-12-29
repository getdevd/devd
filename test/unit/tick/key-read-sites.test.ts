/**
 * Each site that now reads by key gives the result and the store writes its old whole-kind
 * code gave. The old code stays here as the reference; each runs on its own copy of one store.
 */
import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { GateCheck } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type EventRow, type SessionRow, Store } from "../../../src/core/store.ts";
import { driftOf, lastCardOpen, passingByProject } from "../../../src/poll/gate-drift.ts";
import { specCapReminders } from "../../../src/poll/spec-cap-reminders.ts";
import { GONE_WINDOW_MS, goneCandidates } from "../../../src/sessions/lifecycle.ts";
import { runsWithKey } from "../../../src/tick/escalate.ts";
import {
  errorStreak,
  type FlagWritten,
  newTally,
  tellRepeatedError,
} from "../../../src/tick/pass.ts";
import { streakFlags } from "../../../src/tick/rules.ts";
import { lost } from "../../../src/tick/tl-restart.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SID1 = "00000000-0000-4000-8000-0000000000c1";
const SID2 = "00000000-0000-4000-8000-0000000000c2";
const SID3 = "00000000-0000-4000-8000-0000000000c3";
const SID4 = "00000000-0000-4000-8000-0000000000c4";

function openAt(path: string, now = NOW): Store {
  const res = Store.open(path, new FakeClock(now));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

type Row = readonly [kind: string, data: unknown, at?: number];
const ev = (kind: string, data: unknown, at: number): Row => [kind, data, at];

/** Inserts events with the given time and data, in order. */
function insert(path: string, rows: readonly Row[]): void {
  const db = new Database(path);
  db.run("PRAGMA busy_timeout = 5000");
  const ins = db.prepare("INSERT INTO events (at, kind, data) VALUES (?, ?, ?)");
  db.transaction(() => {
    for (const [kind, data, at] of rows) ins.run(at ?? NOW, kind, JSON.stringify(data));
  })();
  db.close();
}

/**
 * Every row of every table but the stored folds, so two copies can be compared for their
 * writes. A fold's own row is where a converted read keeps its state, not a write of the site.
 */
function dump(store: Store, path: string): string {
  store.close();
  const db = new Database(path, { readonly: true });
  const tables = db
    .query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'event_folds' ORDER BY name",
    )
    .all()
    .map((r) => z.object({ name: z.string() }).parse(r).name);
  const out = tables.map((t) => [t, db.query(`SELECT * FROM "${t}" ORDER BY rowid`).all()]);
  db.close();
  return JSON.stringify(out);
}

/**
 * Two copies of one store built by `build`: `old` runs the reference, `neu` the site. `wide`
 * lists the kinds the site read whole through `eventsOfKind` with no bound.
 */
function twins(build: (store: Store, path: string) => void) {
  const dir = tempDir();
  const a = join(dir, "old.db");
  const b = join(dir, "new.db");
  const first = openAt(a);
  build(first, a);
  first.close();
  // Fold the write-ahead log into the file, so the copy holds every row.
  const db = new Database(a);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  copyFileSync(a, b);
  const old = openAt(a);
  const neu = openAt(b);
  const wide: string[] = [];
  const real = neu.eventsOfKind.bind(neu);
  neu.eventsOfKind = (...args: (string | { after?: number; since?: number })[]) => {
    const [head] = args;
    const kinds = args.filter((x): x is string => typeof x === "string");
    if (typeof head === "object") return real(head, ...kinds);
    wide.push(...kinds);
    return real(...kinds);
  };
  return { old, neu, wide, dumps: () => [dump(old, a), dump(neu, b)] };
}

const project = (e: EventRow) => e.data.project;

describe("tick.run walks: errorStreak, tellRepeatedError, streakFlags, runsWithKey", () => {
  function oldErrorStreak(store: Store, p: string, stored: boolean) {
    const runs = store.eventsOfKind("tick.run").filter((e) => project(e) === p);
    let streak = stored ? 0 : 1;
    for (const run of runs.reverse()) {
      const n = run.data.error_events;
      if (typeof n !== "number" || n <= 0) return { streak, since: run.id };
      streak++;
    }
    return { streak, since: 0 };
  }

  async function oldTell(
    p: string,
    ctx: { store: Store; tell: (argv: readonly string[]) => Promise<CommandResult> },
    stored: boolean,
  ) {
    const { streak, since } = oldErrorStreak(ctx.store, p, stored);
    if (streak < 3) return;
    const newest = ctx.store
      .eventsOfKind("tick.error")
      .filter((e) => project(e) === p)
      .pop();
    if (newest === undefined) return;
    const text = String(newest.data.error);
    const card = newest.data.card === null ? "none" : String(newest.data.card);
    const alerts = ctx.store
      .eventsOfKind("tick.error-run")
      .filter((e) => project(e) === p && e.id > since);
    if (alerts[alerts.length - 1]?.data.error === text) return;
    const line = `devd tick: ${p} had a tick.error on ${streak} passes in a row: ${text} (card ${card})`;
    await ctx.tell(["tell", "em", line]);
    ctx.store.appendEvent("tick.error-run", {
      project: p,
      error: text,
      card: newest.data.card ?? null,
    });
  }

  const OK: CommandResult = { exitCode: 0, stdout: "", stderr: "" };

  const ALERTS: readonly ("none" | "before" | "after" | "at")[] = ["none", "before", "after", "at"];

  /** Runs of p and q, with errors, where `alert` places a same-text alert before or after the run start. */
  function errorWorld(alert: "none" | "before" | "after" | "at", clean: boolean) {
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one fixture holds each edge of the run and its alert.
    return (store: Store) => {
      if (clean) store.appendEvent("tick.run", { project: "p", error_events: 0 });
      store.appendEvent("tick.error-run", { project: "p", error: "boom", card: null });
      const start = store.appendEvent("tick.run", { project: "q", error_events: 0 });
      if (alert === "at")
        store.appendEvent("tick.error-run", { project: "p", error: "boom", card: "A-1" });
      for (let i = 0; i < 60; i++) {
        store.appendEvent("tick.run", { project: "q", error_events: 2 });
        store.appendEvent("tick.error", { project: "q", error: "other", card: "Q-1" });
      }
      for (let i = 0; i < 3; i++) {
        store.appendEvent("tick.error", {
          project: "p",
          error: "boom",
          card: i === 2 ? null : "A-1",
        });
        store.appendEvent("tick.run", { project: "p", error_events: 1 });
        store.appendEvent("tick.run", { project: "q", error_events: 0 });
      }
      if (alert === "after")
        store.appendEvent("tick.error-run", { project: "p", error: "boom", card: null });
      if (alert === "before")
        store.appendEvent("tick.error-run", { project: "p", error: "old", card: null });
      expect(start).toBeGreaterThan(0);
    };
  }

  for (const alert of ALERTS)
    for (const clean of [true, false])
      test(`streak and tell: alert ${alert}, clean run ${clean}`, async () => {
        const t = twins(errorWorld(alert, clean));
        for (const stored of [true, false])
          for (const p of ["p", "q", "r"])
            expect(errorStreak(t.neu, p, stored)).toEqual(oldErrorStreak(t.old, p, stored));
        const told: string[][] = [[], []];
        const tell = (i: 0 | 1) => async (argv: readonly string[]) => {
          told[i]?.push([...argv].join(" "));
          return OK;
        };
        const walks = spyOn(t.neu, "eachEventNewestFirst");
        const where = spyOn(t.neu, "eventWhere");
        for (const stored of [true, false]) {
          await oldTell("p", { store: t.old, tell: tell(0) }, stored);
          const ctx = { store: t.neu, tell: tell(1), failed: false, tally: newTally() };
          await tellRepeatedError("p", ctx, stored);
          expect(ctx.failed).toBe(false);
        }
        expect(told[1]).toEqual(told[0] ?? []);
        expect(walks).toHaveBeenCalled();
        expect(where).toHaveBeenCalled();
        expect(t.wide).toEqual([]);
        const [a, b] = t.dumps();
        expect(b).toBe(a ?? "");
      });

  /** The old streak of each card: its first run and the runs in a row, from the whole kind. */
  function oldStreak(store: Store, p: string, cards: readonly string[]) {
    const prior = store.eventsOfKind("tick.run").filter((e) => project(e) === p);
    const out: Record<string, { first: number | null; runs: number }> = {};
    for (const card of cards) {
      let first: EventRow | null = null;
      let runs = 1;
      for (const run of prior.toReversed()) {
        const listed = run.data.unreachable;
        if (!Array.isArray(listed) || !listed.includes(card)) break;
        first = run;
        runs++;
      }
      out[card] = { first: first?.id ?? null, runs };
    }
    return out;
  }

  test("streakFlags flags the cards whose old streak reaches UNREACHABLE_TICKS", () => {
    const t = twins((store) => {
      store.appendEvent("tick.run", { project: "p", unreachable: ["A-1", "B-1", "C-1"] });
      store.appendEvent("tick.run", { project: "p", unreachable: [] });
      for (let i = 0; i < 70; i++) {
        store.appendEvent("tick.run", { project: "p", unreachable: ["C-1", "D-1"] });
        store.appendEvent("tick.run", { project: "q", unreachable: ["A-1", "B-1"] });
      }
      // Exactly two prior runs list A-1: with this run, UNREACHABLE_TICKS (3) in a row.
      store.appendEvent("tick.run", { project: "p", unreachable: ["A-1", "B-1", "C-1"] });
      store.appendEvent("tick.run", { project: "q", unreachable: [] });
      store.appendEvent("tick.run", { project: "p", unreachable: ["A-1", "C-1", "D-1"] });
    });
    const cards = ["A-1", "B-1", "C-1", "D-1", "E-1"];
    const want = oldStreak(t.old, "p", cards);
    const expected = cards
      .filter((c) => want[c]?.first !== null && (want[c]?.runs ?? 0) >= 3)
      .map((c) => ({ card: c, key: `unreachable:${want[c]?.first}` }));
    // D-1 is on 2 runs in a row with this one: one short.
    expect(expected.map((f) => f.card)).toEqual(["A-1", "C-1"]);
    const unreachable = new Map(
      cards.map((c) => [c, { card_id: c, machine: "vm", attention: "unreachable", error: "x" }]),
    );
    const walks = spyOn(t.neu, "eachEventNewestFirst");
    const flags: FlagWritten[] = [];
    streakFlags({ store: t.neu, tally: newTally(), failed: false }, "p", unreachable, flags);
    expect(flags.map((f) => ({ card: f.card, key: f.key }))).toEqual(expected);
    expect(walks).toHaveBeenCalledTimes(1);
    expect(t.wide).toEqual([]);
    t.dumps();
  });

  test("runsWithKey counts the trailing runs of the key after the bound", () => {
    let bounds: number[] = [];
    const t = twins((store) => {
      bounds.push(store.appendEvent("tick.notice", { key: "k" }));
      for (let i = 0; i < 60; i++) {
        store.appendEvent("tick.run", { project: "p", flag_keys: ["k", "j"] });
        store.appendEvent("tick.run", { project: "q", flag_keys: ["j"] });
      }
      bounds.push(store.appendEvent("tick.run", { project: "p", flag_keys: ["j"] }));
      store.appendEvent("tick.run", { project: "p", flag_keys: ["k", "j"] });
      bounds.push(store.appendEvent("tick.run", { project: "p", flag_keys: ["k"] }));
      store.appendEvent("tick.run", { project: "p", flag_keys: "k" });
      store.appendEvent("tick.run", { project: "p", flag_keys: ["k", "j"] });
      store.appendEvent("tick.run", { project: "q", flag_keys: ["k"] });
    });
    bounds = [0, ...bounds];
    const oldRuns = (store: Store, p: string, key: string, after: number) => {
      let n = 0;
      for (const e of store.eventsOfKind({ after }, "tick.run")) {
        if (e.data.project !== p) continue;
        const keys = e.data.flag_keys;
        n = Array.isArray(keys) && keys.includes(key) ? n + 1 : 0;
      }
      return n;
    };
    const walks = spyOn(t.neu, "eachEventNewestFirst");
    for (const after of bounds)
      for (const key of ["k", "j", "x"])
        for (const p of ["p", "q"])
          expect([after, key, p, runsWithKey({ store: t.neu }, p, key, after)]).toEqual([
            after,
            key,
            p,
            oldRuns(t.old, p, key, after),
          ]);
    expect(walks).toHaveBeenCalled();
    expect(t.wide).toEqual([]);
    t.dumps();
  });
});

describe("existence reads", () => {
  test("lost reads the restart act of the key and the session", () => {
    const ids = [SID1, SID2, SID3];
    const t = twins((store) => {
      for (const [i, id] of ids.entries())
        insertOpen(store, {
          session_id: id,
          name: i === 0 ? "tl:p" : `tl:p${i}`,
          role: "tl",
          card_id: null,
          project: "p",
          machine: "hq",
          runtime: "claude",
          handle: "h",
          cwd: "/w",
          status: "running",
          started_at: NOW - 10 + i,
        });
      store.appendEvent("tick.act", { key: "tl-restart:p", session: SID1 });
      for (let i = 0; i < 60; i++) {
        store.appendEvent("tick.act", { key: "tl-restart:q", session: SID2 });
        store.appendEvent("tick.act", { key: `other:${i}`, session: SID2 });
      }
      store.appendEvent("tick.act", { key: "tl-restart:p", session: 5 });
      store.recordSessionExit(SID1, null);
      store.recordSessionExit(SID2, null);
      store.recordSessionExit(SID3, "done");
    });
    const oldLost = (store: Store, p: string, newest: SessionRow) => {
      if (newest.status !== "gone") return false;
      if (newest.exit_reason !== null) return false;
      const key = `tl-restart:${p}`;
      const restarted = store
        .eventsOfKind("tick.act")
        .some((e) => e.data.key === key && e.data.session === newest.session_id);
      return restarted || store.crashResumes(newest.session_id) > 0;
    };
    const exists = spyOn(t.neu, "eventExists");
    const rows = t.old.listSessions();
    expect(rows.map((r) => r.status)).toEqual(["gone", "gone", "gone"]);
    const seen = new Set<boolean>();
    for (const p of ["p", "q", "r"])
      for (const row of rows) {
        const want = oldLost(t.old, p, row);
        seen.add(want);
        expect([p, row.session_id, lost({ store: t.neu }, p, row)]).toEqual([
          p,
          row.session_id,
          want,
        ]);
      }
    expect([...seen].sort()).toEqual([false, true]);
    expect(exists).toHaveBeenCalled();
    expect(t.wide).toEqual([]);
    const [a, b] = t.dumps();
    expect(b).toBe(a ?? "");
  });

  test("pushRefusalOf and refuseStoredPush read the oldest class row of the message", () => {
    const t = twins((store) => {
      for (let i = 0; i < 4; i++)
        store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "em",
          to: "owner",
          text: `[decision] push ${i}`,
          class: i % 2 === 0 ? "decision" : "fyi",
          push_kind: i === 3 ? "digest" : "decision",
        });
      for (let i = 0; i < 60; i++)
        store.appendEvent("owner.push-class", { message: 1000 + i, class: "fyi", push_kind: "x" });
      // A later class row of message 1 and one whose id is a string: the oldest numeric row wins.
      store.appendEvent("owner.push-class", { message: 1, class: "fyi", push_kind: "digest" });
      store.appendEvent("owner.push-class", { message: "2", class: "fyi", push_kind: "digest" });
    });
    const real = t.old.eventWhere.bind(t.old);
    // The old code: the first class row of the message in the whole kind.
    t.old.eventWhere = (kinds, match, end) => {
      if (kinds !== "owner.push-class" || end !== "oldest") return real(kinds, match, end);
      return (
        t.old.eventsOfKind("owner.push-class").find((x) => x.data.message === match.message) ?? null
      );
    };
    const where = spyOn(t.neu, "eventWhere");
    for (const id of [1, 2, 3, 4, 5]) {
      const m = t.old.getMessage(id);
      const n = t.neu.getMessage(id);
      if (m === null || n === null) {
        expect(n).toBe(m);
        continue;
      }
      expect(t.neu.pushRefusalOf(n, 30)).toBe(t.old.pushRefusalOf(m, 30));
      t.old.refuseStoredPush(m, "kind");
      t.neu.refuseStoredPush(n, "kind");
    }
    expect(t.neu.refusedPushes()).toEqual(t.old.refusedPushes());
    expect(where).toHaveBeenCalled();
    expect(t.wide).toEqual([]);
    const [a, b] = t.dumps();
    expect(b).toBe(a ?? "");
  });
});

describe("newest reads", () => {
  test("specCapReminders: a reminder at exactly 30 minutes is due, one at 29 is not", () => {
    const t = twins((store, path) => {
      const ids = [1, 2, 3, 4].map((i) =>
        store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tl:p",
          to: "em",
          text: `notice ${i}`,
        }),
      );
      const [a, b, c] = ids;
      insert(path, [
        ...ids.map((id) => ev("spec.cap-noticed", { card: `A-${id}`, message: id }, NOW - HOUR)),
        ["spec.cap-reminded", { card: "A", notice: a, message: 99 }, NOW - 30 * MIN],
        ["spec.cap-reminded", { card: "A", notice: b, message: 99 }, NOW - 29 * MIN],
        // The newest by id decides, not the newest in time, as before.
        ["spec.cap-reminded", { card: "A", notice: c, message: 98 }, NOW - 5 * MIN],
        ["spec.cap-reminded", { card: "A", notice: c, message: 98 }, NOW - 50 * MIN],
        ...Array.from({ length: 60 }, (_, i) =>
          ev("spec.cap-reminded", { card: "X", notice: 1000 + i, message: 97 }, NOW),
        ),
        ["spec.cap-reminded", { card: "A", notice: String(ids[3]), message: 96 }, NOW],
      ]);
    });
    const clock = new FakeClock(NOW);
    const oldReminders = (store: Store): number[] =>
      store.atomicallyNow(() => {
        const seen = new Set<number>();
        const decisions = store.specDecisionKeys();
        const notices = store.eventsOfKind("spec.cap-noticed").flatMap((notice) => {
          const { card, message } = notice.data;
          if (typeof card !== "string" || typeof message !== "number") return [];
          return [{ card, message, at: notice.at }];
        });
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the old code, copied as the reference.
        const due = notices.filter(({ card, message, at }) => {
          if (store.getMessage(message) === null || clock.now() - at < 10 * MIN) return false;
          if (decisions.has(JSON.stringify([card, message]))) return false;
          const last = store
            .eventsOfKind("spec.cap-reminded")
            .filter((e) => e.data.notice === message)
            .at(-1);
          if (last !== undefined && clock.now() - last.at < 30 * MIN) return false;
          if (seen.has(message)) return false;
          seen.add(message);
          return true;
        });
        if (due.length === 0) return [];
        const recent = [...due]
          .sort((x, y) => y.message - x.message)
          .slice(0, 5)
          .map((n) => n.message)
          .join(", ");
        const id = store.addMessage({
          kind: "spec-cap-digest",
          type: "message",
          from: "poll",
          to: "em",
          text: `specification caps: ${due.length} notices need a decision. Recent notice IDs: ${recent}. Full originals (filter IDs before display): devd messages em --json`,
        });
        for (const n of due)
          store.appendEvent("spec.cap-reminded", { card: n.card, notice: n.message, message: id });
        return [id];
      });
    const where = spyOn(t.neu, "eventWhere");
    const want = oldReminders(t.old);
    expect(specCapReminders(t.neu, clock)).toEqual(want);
    expect(want).toHaveLength(1);
    // Notice 1 (exactly 30 minutes), 3 (its newest row by id is 50 minutes old) and 4 (no
    // numeric reminder) are due; 2 (29 minutes) is not.
    expect(t.old.getMessage(want[0] ?? 0)?.text).toContain("Recent notice IDs: 4, 3, 1.");
    expect(where).toHaveBeenCalled();
    // The loop over the notices reads its whole kind; only the reminder read was converted.
    expect(t.wide).toEqual(["spec.cap-noticed"]);
    const [a, b] = t.dumps();
    expect(b).toBe(a ?? "");
  });

  test("goneCandidates reads the newest outcome of the card, at the window edge", () => {
    const sessions: readonly {
      id: string;
      card: string;
      machine: string;
      reason: "done" | "blocked";
    }[] = [
      { id: SID1, card: "A-1", machine: "w1", reason: "done" },
      { id: SID2, card: "A-2", machine: "w1", reason: "blocked" },
      { id: SID3, card: "A-3", machine: "w2", reason: "done" },
      { id: SID4, card: "A-4", machine: "w1", reason: "done" },
    ];
    const t = twins((store, path) => {
      store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
      store.setMachinePower({ machine: "w2", state: "stopped", changed_at: 1, idle_polls: 0 });
      for (const s of sessions) {
        insertOpen(store, {
          session_id: s.id,
          name: `eng:${s.card}`,
          role: "engineer",
          card_id: s.card,
          project: "p",
          machine: s.machine,
          runtime: "claude",
          handle: "h",
          cwd: "/w",
          status: "running",
          started_at: NOW - 3 * DAY,
        });
        store.recordSessionExit(s.id, s.reason);
      }
      insert(path, [
        ["card.done", { card: "A-1", session: SID1 }, NOW - 2 * DAY],
        ...Array.from({ length: 60 }, (_, i) =>
          ev(i % 2 ? "card.done" : "card.blocked", { card: `X-${i}` }, NOW),
        ),
        // Exactly GONE_WINDOW_MS old: still a candidate.
        ["card.blocked", { card: "A-1", session: SID1 }, NOW - GONE_WINDOW_MS],
        ["card.done", { card: "A-2", session: SID2 }, NOW],
        ["card.landed", { card: "A-2" }, NOW],
        ["card.done", { card: "A-3", session: SID3 }, NOW],
        ["card.blocked", { card: "A-4", session: SID4 }, NOW],
        ["card.done", { card: "A-4", session: SID4 }, NOW - GONE_WINDOW_MS - 1],
      ]);
    });
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the old code, copied as the reference.
    const oldGone = (store: Store) => {
      const checked = store.eventsOfKind("session.gone-checked");
      const found: { session: string; outcome: number }[] = [];
      for (const row of store.listSessions()) {
        if (row.status !== "gone" || row.machine === "hq" || row.role !== "engineer") continue;
        const since = row.resumed_at ?? row.started_at;
        if (checked.some((e) => e.data.session === row.session_id && e.at > since)) continue;
        if (row.card_id === null || (row.exit_reason !== "done" && row.exit_reason !== "blocked"))
          continue;
        if (store.getMachinePower(row.machine)?.state !== "running") continue;
        const outcome = store
          .cardEvents(row.card_id)
          .filter((e) => e.kind === "card.done" || e.kind === "card.blocked")
          .at(-1);
        if (outcome === undefined || NOW - outcome.at > GONE_WINDOW_MS) continue;
        found.push({ session: row.session_id, outcome: outcome.id });
      }
      return found;
    };
    const where = spyOn(t.neu, "eventWhere");
    const got = goneCandidates({ store: t.neu, clock: new FakeClock(NOW) }).map((c) => ({
      session: c.row.session_id,
      outcome: c.outcome.id,
    }));
    const want = oldGone(t.old);
    expect(got).toEqual(want);
    expect(want.map((c) => c.session)).toEqual([SID1, SID2]);
    expect(where).toHaveBeenCalled();
    // The gone-checked read is a stored fold: no read of a whole kind is left.
    expect(t.wide).toEqual([]);
    const [a, b] = t.dumps();
    expect(b).toBe(a ?? "");
  });

  test("lastCardOpen reads the newest filed card of the project", async () => {
    const t = twins((store) => {
      store.appendEvent("gate.cut-filed", { project: "p", card: "A-3" });
      store.appendEvent("gate.cut-filed", { project: "q", card: "A-2" });
      for (let i = 0; i < 60; i++)
        store.appendEvent("gate.cut-filed", { project: "x", card: "A-3" });
      store.appendEvent("gate.cut-filed", { project: "p", card: "A-2" });
      store.appendEvent("gate.cut-filed", { project: "q", card: "A-3" });
      store.appendEvent("gate.cut-filed", { project: "r", card: "A-3" });
      store.appendEvent("gate.cut-filed", { project: "r", card: 7 });
    });
    const tracker = new FakeTracker([
      { id: "doing", name: "Doing", type: "started" },
      { id: "done", name: "Done", type: "completed" },
    ]);
    tracker.put("A-2", "Done");
    tracker.put("A-3", "Doing");
    const oldOpen = async (store: Store, p: string) => {
      const last = store
        .eventsOfKind("gate.cut-filed")
        .filter((e) => e.data.project === p)
        .at(-1);
      if (last === undefined || typeof last.data.card !== "string") return false;
      const found = await tracker.card(LinearId.parse(last.data.card));
      if (!found.ok) return null;
      const type = found.value.state.type;
      return type !== "completed" && type !== "canceled";
    };
    const where = spyOn(t.neu, "eventWhere");
    const got: (boolean | null)[] = [];
    for (const p of ["p", "q", "r", "s"]) {
      const want = await oldOpen(t.old, p);
      got.push(want);
      const read = await lastCardOpen(t.neu, p, tracker);
      expect([p, "error" in read ? null : read.open]).toEqual([p, want]);
    }
    expect(got).toEqual([false, true, false, false]);
    expect(where).toHaveBeenCalled();
    expect(t.wide).toEqual([]);
    t.dumps();
  });
});

describe("gate drift reads the 7 days its windows lie in", () => {
  const oldPassing = (store: Store) => {
    const byProject = new Map<string, { at: number; gate: number; slowest: unknown }[]>();
    for (const e of store.eventsOfKind("verify.attempt")) {
      const gate = e.data.gate_s;
      const card = e.data.card;
      if (e.data.outcome !== "passed" || typeof gate !== "number" || typeof card !== "string")
        continue;
      const project = store.newestEngineerSession(card)?.project ?? null;
      if (project === null) continue;
      const list = byProject.get(project) ?? [];
      list.push({ at: e.at, gate, slowest: e.data.slowest });
      byProject.set(project, list);
    }
    return byProject;
  };

  /** Passing verifies at both edges of both windows, and around them. */
  const edges = [
    NOW + 1,
    NOW,
    NOW - DAY,
    NOW - DAY - 1,
    NOW - 6 * DAY,
    NOW - 6 * DAY - 1,
    NOW - 7 * DAY,
    NOW - 7 * DAY - 1,
    NOW - 8 * DAY,
  ];

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: each gate setting and project is compared.
  test("each project's drift equals the old drift, for several gate settings", () => {
    const t = twins((store, path) => {
      const owners: readonly (readonly [string, string])[] = [
        ["A-1", "p"],
        ["B-1", "q"],
      ];
      for (const [card, project] of owners)
        insertOpen(store, {
          session_id: card === "A-1" ? SID1 : SID2,
          name: `eng:${card}`,
          role: "engineer",
          card_id: card,
          project,
          machine: "w1",
          runtime: "claude",
          handle: "h",
          cwd: "/w",
          status: "running",
          started_at: 1,
        });
      insert(path, [
        ...edges.flatMap((at, i) => [
          ev(
            "verify.attempt",
            { card: "A-1", outcome: "passed", gate_s: 100 + 50 * i, slowest: [] },
            at,
          ),
          ev("verify.attempt", { card: "B-1", outcome: "passed", gate_s: 900 - 60 * i }, at),
          ev("verify.attempt", { card: "A-1", outcome: "failed", gate_s: 5 }, at),
          ev("verify.attempt", { card: "C-1", outcome: "passed", gate_s: 5 }, at),
        ]),
      ]);
    });
    const since = spyOn(t.neu, "eventsOfKind");
    const neu = passingByProject(t.neu, NOW);
    expect(JSON.stringify(since.mock.calls)).toBe(
      JSON.stringify([[{ since: NOW - 7 * DAY }, "verify.attempt"]]),
    );
    const old = oldPassing(t.old);
    let drifts = 0;
    for (const minVerifies of [1, 2, 3])
      for (const ceilingS of [100, 500, 2000])
        for (const project of ["p", "q", "r"]) {
          const g: GateCheck = {
            ceilingS,
            alertPercent: 90,
            growthPercent: 10,
            intervalHours: 24,
            minVerifies,
          };
          const want = driftOf(old.get(project) ?? [], g, NOW);
          if (want !== null) drifts++;
          expect([project, g, driftOf(neu.get(project) ?? [], g, NOW)]).toEqual([project, g, want]);
        }
    expect(drifts).toBeGreaterThan(0);
    expect(t.wide).toEqual([]);
    t.dumps();
  });
});
