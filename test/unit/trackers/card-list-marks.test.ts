/**
 * Every card-list request of a tracker carries the two marks of its log record, also when the
 * caller (a command that reads on its own) gave none.
 * Command: bun test test/unit/trackers/card-list-marks.test.ts
 */
import { expect, test } from "bun:test";
import { inCallContext } from "../../../src/core/call-context.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-dup", name: "Duplicate", type: "duplicate" },
];

test("a list read with no caller marks is marked from the states the tracker read", async () => {
  const clock = new FakeClock(1000);
  const logger = new MemoryLogger(clock);
  const send: Send = async (query) =>
    query.includes("DevdStates")
      ? { teams: { nodes: [{ states: { nodes: STATES } }] } }
      : { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
  const tracker = createLinearTracker(connection, send, logger, clock);
  await tracker.states();
  await tracker.cardsInStates(["s-todo"]);
  await tracker.cardsInStates(["s-done", "s-dup"]);
  await tracker.cardsInStates(["s-dup"], 5);
  const lists = logger.lines.flatMap((l) =>
    l.kind === "tracker_call" && l.operation === "DevdCards" ? [l] : [],
  );
  expect(lists.map((l) => [l.closed_states, l.changed_since])).toEqual([
    [false, false],
    [true, false],
    [true, true],
  ]);
});

test("a request made inside a step names the step in its record", async () => {
  const clock = new FakeClock(1000);
  const logger = new MemoryLogger(clock);
  const send: Send = async () => ({ issue: null });
  const tracker = createLinearTracker(connection, send, logger, clock);
  await inCallContext({ step: "backfillStages" }, () => tracker.card(LinearId.parse("MOX-7")));
  await tracker.card(LinearId.parse("MOX-7"));
  const steps = logger.lines.flatMap((l) => (l.kind === "tracker_call" ? [l.step ?? null] : []));
  expect(steps).toEqual(["backfillStages", null]);
});
