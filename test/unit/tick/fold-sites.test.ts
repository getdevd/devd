/**
 * The converted fold sites on the edges they depend on: each gives the same result, and
 * writes the same events, as its old code (copied here) on a twin of the same store.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { apiKeyEnvOf, type Config } from "../../../src/core/config.ts";
import { closeoutsFold } from "../../../src/core/folds/closeouts.ts";
import { sessionExitsFold } from "../../../src/core/folds/session-exits.ts";
import { tlWakesFold } from "../../../src/core/folds/tl-wakes.ts";
import { LinearId } from "../../../src/core/ids.ts";
import type { EventRow, Store } from "../../../src/core/store.ts";
import { cardRevision, recordCardEdit } from "../../../src/tick/card-rev.ts";
import { closeoutsOf } from "../../../src/tick/finish.ts";
import { groomWakesInHour, wakeSuppressed } from "../../../src/tick/tl-wake.ts";
import { settleUnsetKeys, unsetKeyReported } from "../../../src/tick/unset-keys.ts";
import { insertRows, newStorePath, openStore, type RawEvent } from "../../helpers/fold-rows.ts";

const T0 = 1_800_000_000_000;

/** The events of a store, for comparing what two copies wrote. */
function eventsOf(path: string): unknown[] {
  const db = new Database(path, { readonly: true });
  const rows = db.query("SELECT id, at, kind, data FROM events ORDER BY id").all();
  db.close();
  return rows;
}

/** Two stores with the same rows: one for the old code, one for the site. */
function twins(rows: readonly RawEvent[]) {
  const a = newStorePath("old.db");
  const b = newStorePath("new.db");
  insertRows(a, rows);
  insertRows(b, rows);
  return { a, b, old: openStore(a), neu: openStore(b) };
}

describe("unset keys: report, clear, report again", () => {
  const LEGACY = /^connection "(.+)": the API key variable .+ is not set$/;
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the old code, copied as the reference.
  function oldOpen(store: Store): Set<string> {
    const open = new Set<string>();
    for (const e of store.eventsOfKind("tick.error", "tick.key-clear")) {
      const d = e.data;
      const c =
        typeof d.connection === "string"
          ? d.connection
          : typeof d.error === "string"
            ? (LEGACY.exec(d.error)?.[1] ?? null)
            : null;
      if (c === null) continue;
      if (e.kind === "tick.key-clear") open.delete(c);
      else open.add(c);
    }
    return open;
  }
  function oldSettle(store: Store, config: Config, env: Record<string, string | undefined>) {
    const open = oldOpen(store);
    for (const name of [...open]) {
      const configured = config.connections?.[name];
      const value = configured === undefined ? undefined : env[apiKeyEnvOf(configured) ?? ""];
      if (configured !== undefined && (value === undefined || value === "")) continue;
      store.appendEvent("tick.key-clear", { connection: name });
      open.delete(name);
    }
    return open;
  }
  const config: Config = {
    connections: {
      c1: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K1",
        states: { ready: "a", in_progress: "a", in_review: "a", done: "a" },
      },
    },
  };

  test("each step reads and writes as the old code", () => {
    const t = twins([
      ["tick.error", { error: 'connection "c1": the API key variable K1 is not set' }, T0],
      ["tick.error", { connection: "gone" }, T0],
    ]);
    const steps: { env: Record<string, string | undefined>; report?: string }[] = [
      { env: {} },
      { env: { K1: "set" } },
      { env: {}, report: "c1" },
      { env: {} },
      { env: { K1: "" } },
    ];
    for (const step of steps) {
      if (step.report !== undefined) {
        t.old.appendEvent("tick.error", { connection: step.report });
        t.neu.appendEvent("tick.error", { connection: step.report });
      }
      const want = [...oldSettle(t.old, config, step.env)];
      const got = [...settleUnsetKeys({ store: t.neu, config, env: step.env })];
      expect(got).toEqual(want);
      expect(unsetKeyReported({ store: t.neu }, "c1")).toBe(oldOpen(t.old).has("c1"));
    }
    t.old.close();
    t.neu.close();
    expect(eventsOf(t.b)).toEqual(eventsOf(t.a));
  });
});

describe("TL wake: an act and a failure of two keys under one prefix", () => {
  const timeOf = (e: EventRow) => (typeof e.data.at === "number" ? e.data.at : e.at);
  function oldSuppressed(events: readonly EventRow[], key: string, now: number) {
    let act: EventRow | null = null;
    let failedAfter = false;
    for (const e of events) {
      if (typeof e.data.key !== "string" || !e.data.key.startsWith(key)) continue;
      if (e.kind === "tick.act") {
        act = e;
        failedAfter = false;
      } else if (e.kind === "tlwake.failed") failedAfter = true;
    }
    return act !== null && !failedAfter && now - timeOf(act) < 15 * 60_000;
  }
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the old code, copied as the reference.
  function oldGroom(events: readonly EventRow[], project: string, now: number): number {
    const acts: { key: string; attempt: unknown; at: number; groom: boolean }[] = [];
    for (const e of events) {
      if (typeof e.data.key !== "string" || !e.data.key.startsWith(`tlwake:${project}:`)) continue;
      if (e.kind === "tick.act") {
        acts.push({
          key: e.data.key,
          attempt: e.data.attempt,
          at: timeOf(e),
          groom: e.data.groom === true,
        });
      } else if (e.kind === "tlwake.failed") {
        const last = acts.findLastIndex(
          (x) => x.key === e.data.key && x.attempt === e.data.attempt,
        );
        if (last >= 0) acts.splice(last, 1);
      }
    }
    return acts.filter((x) => x.groom && now - x.at < 3_600_000).length;
  }
  const P = "tlwake:p:A-1:";
  const act = (key: string, attempt: string, groom = false): RawEvent => [
    "tick.act",
    { key, attempt, groom },
    T0,
  ];
  const fail = (key: string, attempt: string): RawEvent => ["tlwake.failed", { key, attempt }, T0];
  const ORDERS: readonly (readonly RawEvent[])[] = [
    [act(`${P}a`, "1"), fail(`${P}b`, "2")],
    [fail(`${P}b`, "2"), act(`${P}a`, "1")],
    [act(`${P}a`, "1"), fail(`${P}a`, "1")],
    [act(`${P}a`, "1", true), act(`${P}a`, "1"), fail(`${P}a`, "1")],
    [act(`${P}a`, "1", true), fail(`${P}b`, "1")],
    [act(`${P}a`, "1"), act(`${P}a`, "1", true), fail(`${P}a`, "1"), fail(`${P}a`, "1")],
  ];
  for (const [i, rows] of ORDERS.entries()) {
    test(`order ${i + 1}`, () => {
      const t = twins(rows);
      const events = t.old.eventsOfKind("tick.act", "tlwake.failed");
      const wakes = t.neu.fold(tlWakesFold);
      const now = T0 + 60_000;
      expect(wakeSuppressed(wakes, P, now)).toBe(oldSuppressed(events, P, now));
      expect(groomWakesInHour(wakes, "p", now)).toBe(oldGroom(events, "p", now));
      t.old.close();
      t.neu.close();
    });
  }
});

describe("missing against null fields", () => {
  test("closeouts: a null connection matches none, a missing one matches every connection", () => {
    const t = twins([
      ["card.landed", { card: "A-1", connection: null }, T0],
      ["card.landed", { card: "A-2" }, T0 + 1],
      ["card.closeout", { card: "A-2", connection: "c2" }, T0 + 2],
      ["card.landed", { card: "A-3", connection: "c1" }, T0 + 3],
    ]);
    const byCard = t.neu.fold(closeoutsFold);
    expect(closeoutsOf(byCard, "c1").map((x) => [x.card, x.landed?.id, x.closeout])).toEqual([
      ["A-2", 2, undefined],
      ["A-3", 4, undefined],
    ]);
    expect(closeoutsOf(byCard, "c2").map((x) => [x.card, x.landed?.id, x.closeout])).toEqual([
      ["A-2", 2, 3],
    ]);
    t.old.close();
    t.neu.close();
  });

  test("session exits: a null or missing name or session is not counted", () => {
    const t = twins([
      ["session.exit", { session: null, name: "em" }, T0],
      ["session.exit", { session: "s1", name: null, at: null }, T0 + 5],
      ["session.exit", { session: "s2" }, T0 + 6],
    ]);
    const f = t.neu.fold(sessionExitsFold);
    expect([...f.timeBySession]).toEqual([
      ["s1", T0 + 5],
      ["s2", T0 + 6],
    ]);
    expect([...f.idByName]).toEqual([["em", 1]]);
    t.old.close();
    t.neu.close();
  });
});

describe("writes", () => {
  test("recordCardEdit writes what the old code writes", () => {
    const t = twins([["card.text-rev", { card: "A-1", rev: null, hash: null }, T0]]);
    const card = LinearId.parse("A-1");
    // The edit record: written for a changed text only, with the stored text revision. The save
    // of the text raises the revision first, as `editCard` does.
    const edits: [string, string | null, boolean][] = [
      ["t1", null, true],
      ["t1", "t1", false],
      ["t2", "t1", true],
      ["t2", "t2", false],
    ];
    for (const [title, before, written] of edits) {
      t.neu.saveCardText({
        card_id: card,
        connection: "c",
        title,
        description: "d",
        saved_at: 1,
      });
      expect(
        recordCardEdit(
          t.neu,
          card,
          { title, description: "d" },
          before === null ? null : { title: before, description: "d" },
        ),
      ).toBe(written);
    }
    expect(cardRevision(t.neu, card)).toBe(2);
    expect(t.neu.eventsOfKind("card.text-rev").map((e) => e.data.rev)).toEqual([null, 1, 2]);
    t.old.close();
    t.neu.close();
    const moved = (path: string) =>
      eventsOf(path).filter((e) => !JSON.stringify(e).includes("card.text-rev"));
    expect(moved(t.b)).toEqual(moved(t.a));
  });
});
