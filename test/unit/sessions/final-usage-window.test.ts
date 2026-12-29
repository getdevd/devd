import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  GONE_WINDOW_MS,
  type LifecycleDeps,
  refreshSessions,
} from "../../../src/sessions/lifecycle.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 10 * GONE_WINDOW_MS;
const OLD = GONE_WINDOW_MS + 1;

class Reads extends StubRunner {
  reads: string[] = [];
  override async usage(s?: SessionRef) {
    this.reads.push(s?.sessionId ?? "?");
    return ok({
      input_tokens: 1,
      cache_read_tokens: 2,
      cache_creation_tokens: 3,
      output_tokens: 4,
    });
  }
}

function world() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Reads();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    recoverSessions: false,
  };
  const at = (t: number) => clock.advance(t - clock.now());
  /** A gone row: started, optionally resumed, and an outcome event, each at an absolute time. */
  const add = (
    id: string,
    o: { start: number; resume?: number; events?: [string, number][]; card?: string | null },
  ) => {
    const card = o.card === undefined ? id : o.card;
    at(o.start);
    store.insertSession({
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: o.start,
    });
    store.recordSessionExit(id, "blocked");
    if (o.resume !== undefined) {
      at(o.resume);
      store.markSessionResumed(id);
      store.recordSessionExit(id, "blocked");
    }
    for (const [kind, t] of o.events ?? []) {
      at(t);
      store.appendEvent(kind, { card: id, session: id });
    }
    at(NOW);
  };
  return { store, runner, deps, add };
}

describe("a gone row past the retry window", () => {
  test("is not read and stays unchanged, resumed rows included", async () => {
    const w = world();
    w.add("old", { start: 1000, events: [["card.blocked", 2000]] });
    w.add("resumed", {
      start: 1000,
      resume: 5000,
      events: [["card.blocked", 3000]],
    });
    const before = w.store.getSession("old");
    const resumedBefore = w.store.getSession("resumed");
    expect((await refreshSessions(w.deps)).ok).toBe(true);
    expect(w.runner.reads).toEqual([]);
    expect(w.store.getSession("old")).toEqual(before);
    expect(w.store.getSession("resumed")).toEqual(resumedBefore);
  });

  test("adds no warning and does not stop the other reads", async () => {
    const w = world();
    for (const id of ["o1", "o2", "o3"]) w.add(id, { start: 1000, events: [["card.done", 2000]] });
    w.add("fresh", { start: NOW - 1000 });
    const res = await refreshSessions(w.deps);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.warnings ?? []).toEqual([]);
    expect(w.runner.reads).toEqual(["fresh"]);
    expect(w.store.getSession("fresh")?.output_tokens).toBe(4);
  });
});

describe("a gone row inside the retry window is read as before", () => {
  test("every in-window case is read and its usage written", async () => {
    const w = world();
    w.add("exact", { start: 1000, events: [["card.blocked", NOW - GONE_WINDOW_MS]] });
    w.add("noevent", { start: NOW - 1000 });
    w.add("nocard", { start: 1000, card: null, events: [["card.blocked", 2000]] });
    w.add("started", { start: NOW - 1000, events: [["card.blocked", 2000]] });
    w.add("resumed", { start: 1000, resume: NOW - 1000, events: [["card.blocked", 2000]] });
    w.add("future", { start: 1000, events: [["card.blocked", NOW + OLD]] });
    w.add("futurestart", { start: NOW + OLD, events: [["card.blocked", 2000]] });
    w.add("newer", {
      start: 1000,
      events: [
        ["card.blocked", 2000],
        ["card.done", NOW - 1000],
      ],
    });
    expect((await refreshSessions(w.deps)).ok).toBe(true);
    const ids = [
      "exact",
      "noevent",
      "nocard",
      "started",
      "resumed",
      "future",
      "futurestart",
      "newer",
    ];
    expect([...w.runner.reads].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const row = w.store.getSession(id);
      expect(row?.final_usage_at).not.toBeNull();
      expect(row?.input_tokens).toBe(1);
      expect(row?.cache_read_tokens).toBe(2);
      expect(row?.cache_creation_tokens).toBe(3);
      expect(row?.output_tokens).toBe(4);
    }
  });

  test("a row with final usage set is not read", async () => {
    const w = world();
    w.add("done", { start: NOW - 1000 });
    expect((await refreshSessions(w.deps)).ok).toBe(true);
    expect(w.runner.reads).toEqual(["done"]);
    const row = w.store.getSession("done");
    expect((await refreshSessions(w.deps)).ok).toBe(true);
    expect(w.runner.reads).toEqual(["done"]);
    expect(w.store.getSession("done")).toEqual(row);
  });
});
