import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { EscalationLevel } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RunRow = z.object({ id: z.number(), kind: z.string() });
const TO: EscalationLevel[] = ["tl", "em", "owner"];
const FLAG = { card: "A-1", key: "A-1:blocked", text: "A-1 is blocked: R" };

function openStore() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function addSessions(store: Store) {
  for (const name of ["tl:p", "em"])
    store.insertSession({
      session_id: `s-${name}`,
      name,
      role: name === "em" ? "em" : "tl",
      card_id: null,
      project: name === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
}

describe("eventsOfKind with a lower id bound", () => {
  test("returns the unbounded rows above the bound, in order", () => {
    const store = openStore();
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push(store.appendEvent("tick.run", { i }));
    ids.push(store.appendEvent("tick.notice", { key: "k" }));
    const bound = ids[2] ?? 0;
    const got = (() => {
      try {
        return store.eventsOfKind({ after: bound }, "tick.run", "tick.notice");
      } catch {
        return null;
      }
    })();
    expect(got).not.toBeNull();
    expect(got?.map((e) => e.id)).toEqual(ids.slice(3));
    expect(store.eventsOfKind("tick.run", "tick.notice").map((e) => e.id)).toEqual(ids);
    expect(store.eventsOfKind("tick.run").map((e) => e.id)).toEqual(ids.slice(0, 6));
  });
});

/** Records, per events query, how many `tick.run` rows the SQL returns before any filter. */
function countRunRows(returned: number[][]) {
  const proto = Database.prototype;
  const realQuery = proto.query;
  const patched = new WeakSet<object>();
  const wrapped = function (this: Database, sql: string) {
    const stmt = Reflect.apply(realQuery, this, [sql]);
    // A statement the driver caches is patched once.
    if (patched.has(stmt)) return stmt;
    patched.add(stmt);
    const all = stmt.all.bind(stmt);
    Reflect.set(stmt, "all", (...args: unknown[]) => {
      const rows = Reflect.apply(all, stmt, args);
      const runs = z
        .array(z.unknown())
        .parse(rows)
        .flatMap((r) => {
          const row = RunRow.safeParse(r);
          return row.success && row.data.kind === "tick.run" ? [row.data.id] : [];
        });
      if (runs.length > 0) returned.push(runs);
      return rows;
    });
    return stmt;
  };
  Reflect.set(proto, "query", wrapped);
  return () => Reflect.set(proto, "query", realQuery);
}

describe("the escalation level read of tick.run", () => {
  test("the query returns only the runs after the last notice", async () => {
    const mod = await import("../../../src/tick/escalate.ts").catch(() => null);
    expect(mod?.escalate).toBeDefined();
    if (!mod) throw new Error("escalate module missing");
    const store = openStore();
    addSessions(store);
    const told: string[][] = [];
    const ctx = {
      store,
      tell: async (argv: readonly string[], before?: () => void) => {
        before?.();
        told.push([...argv]);
        return { exitCode: 0, stdout: "queued", stderr: "" };
      },
      escalation: {
        to: TO,
        afterTicks: 3,
        noticesPerHour: 1000,
      },
      life: { clock: new FakeClock(1_000) },
      tally: { notices: 0 },
    };
    const flags = ["a", "b", "c"].map((k) => ({ ...FLAG, card: `${k}-1`, key: `${k}:blocked` }));
    const keys = flags.map((f) => f.key);
    for (let i = 0; i < 200; i++) store.appendEvent("tick.run", { project: "p", flag_keys: keys });
    for (const key of keys) store.appendEvent("tick.notice", { key, level: "tl" });
    // Three newer runs hold the keys a and b; none holds c.
    const newer: number[] = [];
    for (let i = 0; i < 3; i++)
      newer.push(
        store.appendEvent("tick.run", { project: "p", flag_keys: ["a:blocked", "b:blocked"] }),
      );
    const returned: number[][] = [];
    const restore = countRunRows(returned);
    try {
      await mod.escalate("p", ctx, flags, () => {});
    } finally {
      restore();
    }
    const levelsOf = (k: string) =>
      store
        .eventsOfKind("tick.notice")
        .filter((e) => e.data.key === k)
        .map((e) => e.data.level);
    expect(levelsOf("a:blocked")).toEqual(["tl", "em"]);
    expect(levelsOf("b:blocked")).toEqual(["tl", "em"]);
    expect(levelsOf("c:blocked")).toEqual(["tl"]);
    // Each query returns the 3 newer runs, never an old one.
    expect(returned.length).toBeGreaterThanOrEqual(3);
    // The walk reads newest first.
    for (const ids of returned) expect(ids).toEqual(newer.toReversed());
  });
});
