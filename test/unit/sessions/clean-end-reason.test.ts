import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { type SegmentMessage, Store } from "../../../src/core/store.ts";
import { markGone } from "../../../src/sessions/gone-check.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";

class Reading extends StubRunner {
  turns: SegmentMessage[] = [];
  async messages() {
    return ok(this.turns);
  }
}

const turn = (id: string, at: number, calls: boolean): SegmentMessage => ({
  id,
  model: "claude-opus-5-5",
  tool: "claude",
  cli_version: null,
  at,
  usage: { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 },
  calls_tool: calls,
  background: null,
});

async function end(turns: (start: number) => SegmentMessage[]) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const start = clock.now() - 13_000;
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "devd-session-1",
    cwd: "/w/1",
    status: "running",
    started_at: start,
  });
  const row = store.getSession(ID);
  if (row === null) throw new Error("no row");
  const runner = new Reading();
  runner.turns = turns(start);
  runner.status_.set(ID, "stopped");
  await markGone([row], { runner, clock, logger: new MemoryLogger(clock), store }, "t");
  const reason = store.getSession(ID)?.exit_reason;
  store.close();
  return reason;
}

test("a transcript that closes its last turn gives ended", async () => {
  expect(await end((t) => [turn("m1", t + 1, true), turn("m2", t + 2, false)])).toBe("ended");
});

test("a transcript that stops mid-turn keeps a null reason", async () => {
  expect(await end((t) => [turn("m1", t + 1, false), turn("m2", t + 2, true)])).toBeNull();
});

test("a tool-free turn that a user prompt follows keeps a null reason", async () => {
  expect(
    await end((t) => [
      turn("m1", t + 1, true),
      { ...turn("m2", t + 2, false), prompted_after: true },
    ]),
  ).toBeNull();
});

test("a transcript with no turn since the attempt began keeps a null reason", async () => {
  expect(await end((t) => [turn("m1", t - 5, false)])).toBeNull();
});
