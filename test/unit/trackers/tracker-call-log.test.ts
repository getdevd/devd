import { describe, expect, test } from "bun:test";
import { realCliDeps } from "../../../src/cli/deps.ts";
import { inCallScope } from "../../../src/core/call-scope.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type LogLine, LogRecord, MemoryLogger } from "../../../src/core/log.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const claude = {
  runner: () => {
    throw new Error("no session");
  },
};
const id = LinearId.parse("MOX-7");
const itemInScope = {
  identifier: "MOX-99",
  title: "t",
  url: "u",
  sortOrder: 1,
  priority: 0,
  state: { id: "s", name: "Todo" },
  inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  description: "",
  comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
};

function rig(answer: (n: number) => unknown, tookMs = 40) {
  const clock = new FakeClock(1000);
  const logger = new MemoryLogger(clock);
  let n = 0;
  const send: Send = async () => {
    clock.advance(tookMs);
    const a = answer(n++);
    if (a instanceof Error) throw a;
    return a;
  };
  return { logger, tracker: createLinearTracker(connection, send, logger, clock) };
}

const records = (l: MemoryLogger) => l.lines.filter((x) => x.kind === "tracker_call");

describe("tracker_call records", () => {
  test("ok, with its duration, operation and no scope", async () => {
    const { logger, tracker } = rig(() => ({ issue: null }));
    const res = await tracker.card(id);
    expect(res).toEqual({ ok: false, error: { kind: "not-found", id } });
    expect(records(logger)).toEqual([
      {
        at: 1040,
        kind: "tracker_call",
        operation: "DevdCard",
        duration_ms: 40,
        outcome: "ok",
        scope: null,
      },
    ]);
  });

  test("an empty team list is ok and the method still fails", async () => {
    const { logger, tracker } = rig(() => ({ teams: { nodes: [] } }));
    const res = await tracker.states();
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error.kind).toBe("request-failed");
    expect(records(logger).map((r) => r.kind === "tracker_call" && r.outcome)).toEqual(["ok"]);
  });

  test("not-found, request-failed and bad-response", async () => {
    const nf = rig(() => new Error("Entity not found: Issue"));
    expect(await nf.tracker.card(id)).toEqual({ ok: false, error: { kind: "not-found", id } });
    const rf = rig(() => new Error("boom"));
    const failed = await rf.tracker.states();
    expect(failed.ok === false && failed.error.kind).toBe("request-failed");
    const bad = rig(() => ({ nope: 1 }));
    const res = await bad.tracker.states();
    expect(res.ok === false && res.error.kind).toBe("bad-response");
    const expected = (
      operation: string,
      outcome: "not-found" | "request-failed" | "bad-response",
    ): Extract<LogLine, { kind: "tracker_call" }>[] => [
      { at: 1040, kind: "tracker_call", operation, duration_ms: 40, outcome, scope: null },
    ];
    expect(records(nf.logger)).toEqual(expected("DevdCard", "not-found"));
    expect(records(rf.logger)).toEqual(expected("DevdStates", "request-failed"));
    expect(records(bad.logger)).toEqual(expected("DevdStates", "bad-response"));
  });

  test("the scope label is recorded inside a call scope", async () => {
    const { logger, tracker } = rig(() => ({ teams: { nodes: [{ states: { nodes: [] } }] } }));
    const scope = { signal: new AbortController().signal, label: "tracker.states", limitMs: 5 };
    await inCallScope(scope, () => tracker.states());
    const r = records(logger)[0];
    expect(r?.kind === "tracker_call" && r.scope).toBe("tracker.states");
  });

  test("a comment writes two records", async () => {
    const { logger, tracker } = rig((n) =>
      n === 0
        ? { issue: { id: "uuid" } }
        : { commentCreate: { success: true, comment: { id: "k1" } } },
    );
    expect((await tracker.comment(id, "hi")).ok).toBe(true);
    expect(records(logger).map((r) => r.kind === "tracker_call" && r.operation)).toEqual([
      "DevdIssueUuid",
      "DevdComment",
    ]);
  });

  test("the record holds no query text, variable, id or key", async () => {
    const clock = new FakeClock(0);
    const logger = new MemoryLogger(clock);
    const sent: string[] = [];
    const deps = realCliDeps(fetch, claude, clock, {
      logger,
      rawSend: async (key, query) => {
        sent.push(key, query);
        clock.advance(7);
        // The write check reads the item first: the answer is an item in scope.
        return query.includes("DevdCard(") ? { issue: itemInScope } : { issue: { id: "u" } };
      },
    });
    const tracker = deps.tracker(
      "p",
      { ...connection, owns: { teams: ["MOX"] } },
      "KEY-SENTINEL-1",
    );
    await tracker.comment(LinearId.parse("MOX-99"), "BODY-SENTINEL-2");
    const line = JSON.stringify(logger.lines);
    expect(sent[0]).toBe("KEY-SENTINEL-1");
    expect(logger.lines.length).toBeGreaterThan(0);
    for (const s of [
      "KEY-SENTINEL-1",
      "BODY-SENTINEL-2",
      "MOX-99",
      "issueId",
      "commentCreate",
      "$body",
    ])
      expect(line).not.toContain(s);
  });

  test("the production wiring writes to the supplied logger on the supplied clock", async () => {
    const clock = new FakeClock(500);
    const logger = new MemoryLogger(clock);
    const deps = realCliDeps(fetch, claude, clock, {
      logger,
      rawSend: async () => {
        clock.advance(123);
        return { teams: { nodes: [{ states: { nodes: [] } }] } };
      },
    });
    await deps.tracker("p", connection, "k").states();
    expect(logger.lines).toEqual([
      {
        at: 623,
        kind: "tracker_call",
        operation: "DevdStates",
        duration_ms: 123,
        outcome: "ok",
        scope: null,
      },
    ]);
  });

  test("LogRecord parses a tracker_call and refuses an unknown key", () => {
    const rec = {
      kind: "tracker_call",
      operation: "X",
      duration_ms: 1,
      outcome: "ok",
      scope: null,
    };
    expect(LogRecord.safeParse(rec).success).toBe(true);
    expect(LogRecord.safeParse({ ...rec, query: "q" }).success).toBe(false);
  });
});
