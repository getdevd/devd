/** The turn fields of a message survive the remote worker wire, and the tick reads them on HQ. */

import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { timedMessages } from "../../../src/sessions/claude/segments.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { firstTurnExit } from "../../../src/tick/first-turn-exit.ts";
import { ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const ID = "22222222-2222-4222-8222-222222222222";
const NOW = 1_800_000_000_000;
const USAGE = {
  input_tokens: 1,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  output_tokens: 1,
};

const entry = (id: string, at: number, content: object[]) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: { id, model: "claude-opus-5-5", content, usage: USAGE },
  });

/** The first turn of a resumed session: a background Bash call, then a text message. */
const transcript = (at: number) =>
  [
    entry("m1", at + 1000, [
      {
        type: "tool_use",
        id: "t1",
        name: "Bash",
        input: { command: "bun run build", run_in_background: true },
      },
    ]),
    entry("m2", at + 2000, [{ type: "text", text: "Waiting for the build." }]),
  ].join("\n");

function world(wireFields: boolean) {
  const clock = new FakeClock(NOW);
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: "eng:B-2",
    role: "engineer",
    card_id: "B-2",
    project: "reads",
    machine: "w1",
    runtime: "claude",
    handle: ID,
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  store.recordSessionExit(ID, null);
  clock.advance(60_000);
  store.markSessionResumed(ID);
  store.recordAutoResume(ID, "message");
  const resumed = clock.now();
  clock.advance(60_000);
  store.recordSessionExit(ID, null);
  // The producer: the worker reads the transcript with the same code the local runner uses.
  const produced = timedMessages([{ path: "t.jsonl", text: transcript(resumed) }]);
  const messages = produced.map((m) =>
    wireFields ? m : { id: m.id, model: m.model, tool: m.tool, at: m.at, usage: m.usage },
  );
  const reply = `${JSON.stringify({ result: "ok", session_id: ID, messages })}\n`;
  const client = workerClient(sequencedTransport([ran(0, reply)]));
  const remote = runnerFor("w1", client, new StubRunner());
  const ctx = { store, life: { runner: new StubRunner(), runnerFor: () => remote } };
  return { store, ctx, produced };
}

test("the producer sets calls_tool and the remote worker wire keeps both fields", async () => {
  const { store, ctx, produced } = world(true);
  expect(produced.map((m) => [m.calls_tool, m.background])).toEqual([
    [true, "bun run build"],
    [false, null],
  ]);
  const session = store.getSession(ID);
  if (session === null) throw new Error("no session");
  expect(await firstTurnExit(ctx, session, "B-2")).toBe("bun run build");
  expect(await firstTurnExit(ctx, session, "B-2")).toBe("bun run build");
  let events = 0;
  store.eachEventNewestFirst("resume.first-turn-exit", { session: ID }, () => {
    events += 1;
    return true;
  });
  expect(events).toBe(1);
});

test("a message without the fields still parses and is no first-turn exit", async () => {
  const { store, ctx } = world(false);
  const session = store.getSession(ID);
  if (session === null) throw new Error("no session");
  expect(await firstTurnExit(ctx, session, "B-2")).toBeNull();
});

test("the last tool record decides: a later foreground call clears the background command", () => {
  const bash = (command: string, background: boolean) => ({
    type: "tool_use",
    id: command,
    name: "Bash",
    input: { command, run_in_background: background },
  });
  const one = timedMessages([
    { path: "t.jsonl", text: entry("m1", NOW, [bash("bun run build", true), bash("ls", false)]) },
  ]);
  expect(one[0]?.background).toBeNull();
  const lines = [
    entry("m2", NOW, [bash("bun run build", true)]),
    entry("m2", NOW, [bash("ls", false)]),
  ].join("\n");
  expect(timedMessages([{ path: "t.jsonl", text: lines }])[0]?.background).toBeNull();
  const kept = [
    entry("m3", NOW, [bash("bun run build", true)]),
    entry("m3", NOW, [{ type: "text", text: "x" }]),
  ].join("\n");
  expect(timedMessages([{ path: "t.jsonl", text: kept }])[0]?.background).toBe("bun run build");
});
