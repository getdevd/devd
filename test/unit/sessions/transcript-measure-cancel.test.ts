/**
 * A transcript measure that ends after its read limit writes nothing: no offsets, rows,
 * revision, usage, buckets or segment messages. The next measure reads those bytes again and
 * commits them.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store, type TranscriptState } from "../../../src/core/store.ts";
import { measureTail } from "../../../src/sessions/claude/transcript-tail.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const { refreshSessions, REMOTE_READ_MS, USAGE_TOTAL_MS } = lifecycle;

const line = (id: string, input: number) =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: "2027-01-15T10:00:00Z",
    message: {
      id,
      model: "m-a",
      content: [{ type: "tool_use", name: "Bash", input: { command: "git status" } }],
      usage: { input_tokens: input, output_tokens: 1 },
    },
  })}\n`;

/** A runner whose transcript measure is the real tail read, delayed by `delayMs` of the clock. */
class Measuring extends StubRunner {
  delayMs = 0;
  bytes: number[] = [];
  readonly path: string;
  readonly clock: FakeClock;
  constructor(path: string, clock: FakeClock) {
    super();
    this.path = path;
    this.clock = clock;
  }
  async measureTranscript(_s: SessionRef, state?: TranscriptState) {
    const read = measureTail([this.path], state ?? { revision: 0, files: [], entries: [] });
    if (read.kind !== "read") throw new Error(read.detail);
    this.bytes.push(read.measure.bytesRead);
    if (this.delayMs > 0) await new Promise<void>((r) => this.clock.timer(this.delayMs, r));
    const { usage, buckets, messages, stage } = read.measure;
    return ok({ usage, buckets, messages, stage });
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

describe("a late transcript measure", () => {
  test("writes nothing, and the next measure reads the bytes again and commits", async () => {
    const dir = tempDir();
    const path = join(dir, "g0.jsonl");
    writeFileSync(path, line("m1", 10) + line("m2", 20));
    const clock = new FakeClock(1_000_000);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: "g0",
      name: "eng:g0",
      role: "engineer",
      card_id: "g0",
      project: "p",
      machine: "m1",
      runtime: "claude",
      handle: "g0",
      cwd: "/w",
      status: "gone",
      started_at: clock.now() - 1000,
    });
    const runner = new Measuring(path, clock);
    const deps: LifecycleDeps = {
      store,
      runner: new StubRunner(),
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(tempDir(), "locks"),
      rolesDir: tempDir(),
      recoverSessions: false,
      usageShareMs: USAGE_TOTAL_MS,
    };
    const before = { state: store.transcriptState("g0"), session: store.getSession("g0") };
    runner.delayMs = REMOTE_READ_MS + 1;
    const late = refreshSessions(deps);
    for (let i = 0; i < 4; i++) {
      await flush();
      clock.advance(REMOTE_READ_MS);
    }
    await late;
    expect(runner.bytes).toHaveLength(1);
    expect(store.transcriptState("g0")).toEqual(before.state);
    expect(store.getSession("g0")).toEqual(before.session);
    const db = new Database(join(dir, "devd.db"), { readonly: true });
    const count = (table: string) =>
      db.query(`SELECT count(*) AS n FROM ${table} WHERE session_id = 'g0'`).get();
    for (const table of ["segment_messages", "session_buckets", "transcript_entries"])
      expect(count(table)).toEqual({ n: 0 });

    runner.delayMs = 0;
    await refreshSessions(deps);
    expect(runner.bytes).toEqual([runner.bytes[0] ?? -1, runner.bytes[0] ?? -1]);
    expect(store.transcriptState("g0").revision).toBe(1);
    expect(store.getSession("g0")?.input_tokens).toBe(30);
    expect(store.getSession("g0")?.final_usage_at).not.toBeNull();
    expect(count("segment_messages")).toEqual({ n: 2 });
    expect(count("transcript_entries")).toEqual({ n: 2 });
  });
});
