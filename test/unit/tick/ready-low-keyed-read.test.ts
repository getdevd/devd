import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { alarmArgv } from "../../helpers/alarm-messages.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

async function load() {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.wakeReadyLow).toBeDefined();
  if (mod === null) throw new Error("tl-wake is missing");
  return mod;
}

function world(floor?: number) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/q", connection: "c" } },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/r"] } },
    },
    ...(floor === undefined ? {} : { tick: { ready_floor: floor } }),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (name: string, role: "tl" | "engineer", project: string, card: string | null) =>
    store.insertSession({
      session_id: `id-${name}`,
      name,
      role,
      card_id: card,
      project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
  session("tl:p", "tl", "p", null);
  session("tl:q", "tl", "q", null);
  session("eng:A-9", "engineer", "p", "A-9");
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const told = alarmArgv(store, "ready-low");
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    tell: async () => ({ exitCode: 1, stdout: "", stderr: "no tell" }),
  };
  const fail = (card: string, text: string) => {
    store.addSpecReview({
      card_id: card,
      round: store.specReviewsForCard(card).length + 1,
      verdict: "FAIL",
      reply: "",
      draft_sha256: sha(text),
      draft: null,
    });
    seedSpecState(store, card, "FAIL");
  };
  return { ctx, store, fake, told, clock, fail, path: join(dir, "devd.db") };
}

function open(path: string): Store {
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

type Run = { sql: string; params: unknown[] };

/**
 * Records every SELECT the code under test runs, with its parameters; the plans pick out events access.
 * The patch holds until `stop` is called.
 */
function recordEventQueries(): { runs: Run[]; stop: () => void } {
  const runs: Run[] = [];
  const original = Database.prototype.query;
  const patched = function (this: Database, sql: string) {
    const stmt = original.call(this, sql);
    if (!/^\s*(SELECT|WITH)/i.test(sql)) return stmt;
    return new Proxy(stmt, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "get" && prop !== "all") return value;
        return (...args: unknown[]) => {
          runs.push({ sql, params: args });
          return value.apply(target, args);
        };
      },
    });
  };
  const put = (value: unknown) =>
    Object.defineProperty(Database.prototype, "query", { value, configurable: true });
  put(patched);
  return {
    runs,
    stop: () => {
      put(original);
    },
  };
}

const ALLOWED =
  /USING INDEX (events_tick_act_key|events_tlwake_failed_key|events_park_card|events_by_card|events_kind_key|events_kind_card_connection) \((kind=\? AND )?(<expr>|ev_key)=\?/;

/** Every recorded query seeks the key index, and none scans the events or a whole kind. */
function expectKeySeeks(path: string, runs: readonly Run[]): number[] {
  const visited: number[] = [];
  const db = new Database(path, { readonly: true });
  for (const r of runs) {
    const stmt = db.query(`EXPLAIN QUERY PLAN ${r.sql}`);
    const rows = z
      .array(z.object({ detail: z.string() }))
      .parse(Reflect.apply(stmt.all, stmt, r.params));
    // A statement that names the events table, under any alias, must seek the key index in every
    // step of its plan; a statement that does not name it is another table's read.
    if (!/\bevents\b/.test(r.sql)) continue;
    for (const d of rows.map((x) => x.detail).filter((x) => /^(SEARCH|SCAN)/.test(x))) {
      expect(d).toMatch(ALLOWED);
      expect(d).not.toContain("SCAN");
    }
    visited.push(rowsVisited(db, r));
  }
  db.close();
  return visited;
}

/** The rows the index range of a query holds: what it visits, before its ORDER BY and LIMIT. */
function rowsVisited(db: Database, r: Run): number {
  const from = r.sql.indexOf("FROM events");
  const end = r.sql.search(/\s+(ORDER BY|LIMIT)\b/);
  const stmt = db.query(`SELECT count(*) AS n ${r.sql.slice(from, end < 0 ? undefined : end)}`);
  return z.object({ n: z.number() }).parse(Reflect.apply(stmt.get, stmt, r.params)).n;
}

function plan(path: string, sql: string, params: Record<string, string | number>): string {
  const db = new Database(path, { readonly: true });
  const rows = z
    .array(z.object({ detail: z.string() }))
    .parse(db.query(`EXPLAIN QUERY PLAN ${sql}`).all(params));
  db.close();
  return rows.map((r) => r.detail).join(" | ");
}

describe("the ready-low wake state is read by key", () => {
  test("wakeReadyLow reads the state of its key only, with many unrelated events in the store", async () => {
    const { wakeReadyLow } = await load();
    const counts: number[][] = [];
    for (const unrelated of [0, 300]) {
      const w = world();
      expect(Reflect.get(w.store, "latestTlWakeAct")).toBeDefined();
      w.fake.put("A-1", "Todo");
      for (const id of ["A-2", "A-3"]) w.fake.put(id, "Backlog", undefined, GROOMED);
      for (let i = 0; i < unrelated; i++) {
        w.store.appendEvent("tick.act", { key: `readylow:o${i}`, action: "tlwake", ready: 0 });
        w.store.appendEvent("tlwake.failed", { key: `readylow:o${i}`, attempt: "x" });
      }
      // The key's own history: an old act, then a failed tell, then an old act.
      const old = NOW - 40 * MIN;
      w.store.appendEvent("tick.act", { key: "readylow:p", action: "tlwake", ready: 1, at: old });
      w.store.appendEvent("tlwake.failed", { key: "readylow:p", attempt: "a" });
      w.store.appendEvent("tick.act", { key: "readylow:p", action: "tlwake", ready: 1, at: old });
      const rec = recordEventQueries();
      try {
        await wakeReadyLow(w.ctx, "p");
      } finally {
        rec.stop();
      }
      expect(w.told.length).toBe(1);
      counts.push(expectKeySeeks(w.path, rec.runs));
    }
    // The rows each read visits are the key's own: the same with and without the unrelated events.
    expect(counts[0]?.length).toBeGreaterThanOrEqual(4);
    expect(counts[1]).toEqual(counts[0]);
    expect(Math.max(...(counts[1] ?? [0]))).toBeLessThanOrEqual(3);
  });

  test("the store answer ignores many unrelated acts and failures, and follows its own key", () => {
    const path = join(tempDir(), "devd.db");
    const store = open(path);
    const key = "readylow:p";
    expect(Reflect.get(store, "latestTlWakeAct")).toBeDefined();
    expect(Reflect.get(store, "tlWakeFailedAfter")).toBeDefined();
    expect(store.latestTlWakeAct(key)).toBeNull();
    store.close();
    const db = new Database(path);
    db.run("BEGIN");
    const add = db.query("INSERT INTO events(at, kind, data) VALUES (1, $kind, $data)");
    for (let i = 0; i < 3_000; i++) {
      add.run({
        $kind: "tick.act",
        $data: JSON.stringify({ key: `readylow:o${i}`, action: "tlwake", ready: 0 }),
      });
      add.run({ $kind: "tlwake.failed", $data: JSON.stringify({ key: `readylow:o${i}` }) });
    }
    db.run("COMMIT");
    db.close();
    const s = open(path);
    expect(s.latestTlWakeAct(key)).toBeNull();
    expect(s.tlWakeFailedAfter(key, 0)).toBe(false);
    s.appendEvent("tick.act", { key, action: "tlwake", ready: 1, at: 5 });
    s.appendEvent("tick.act", { key, action: "tlwake", ready: 2, at: 6 });
    const act = s.latestTlWakeAct(key);
    expect(act?.data.ready).toBe(2);
    expect(s.tlWakeFailedAfter(key, act?.id ?? 0)).toBe(false);
    s.appendEvent("tlwake.failed", { key, attempt: "a" });
    expect(s.tlWakeFailedAfter(key, act?.id ?? 0)).toBe(true);
    s.close();
  });

  test("both queries search an index of the key, so the rows read do not grow with the history", async () => {
    const mod = await import("../../../src/core/store.ts");
    const path = join(tempDir(), "devd.db");
    open(path).close();
    const act = String(Reflect.get(mod, "LATEST_TL_WAKE_ACT_SQL"));
    const failed = String(Reflect.get(mod, "TL_WAKE_FAILED_AFTER_SQL"));
    expect(act).not.toBe("undefined");
    expect(failed).not.toBe("undefined");
    const a = plan(path, act, { $key: "k" });
    expect(a).toContain("USING INDEX events_tick_act_key (<expr>=?)");
    expect(a).not.toContain("SCAN");
    const f = plan(path, failed, { $key: "k", $after: 0 });
    expect(f).toContain("USING INDEX events_tlwake_failed_key (<expr>=? AND rowid>?)");
    expect(f).not.toContain("SCAN");
  });
});
