/**
 * Two real `devd poll` processes, one after the other, on one home: each pass logs its own
 * `tick_timing` records, and the audit reports each pass from the store and the log.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { childEnv, recordChild } from "../../helpers/env.ts";
import { logRecords } from "../../helpers/log-records.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { realClock } from "../../helpers/race.ts";
import { readAudit } from "../../helpers/tick-read-report.ts";
import { tempDir } from "../../helpers/tmp.ts";

const POLL_MS = 20_000;
const NOW = 1_800_000_000_000;

test(
  "two poll processes log their own tick_timing records and the audit reports each pass",
  async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        machines: { hq: { slots: 4 } },
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "K",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { reads: { repo: "/r/a", connection: "c" } },
      }),
    );
    const db = join(home, ".devd", "devd.db");
    const log = join(home, ".devd", "devd.log");
    const opened = Store.open(db, new FakeClock(NOW));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.close();
    const poll = async (card: string, ms: number, now: number) => {
      const res = await run(
        {
          cmd: process.execPath,
          args: [
            join(REPO_ROOT, "test/integration/cli/poll-timing.worker.ts"),
            home,
            card,
            String(ms),
            String(now),
          ],
          purpose: "test: one devd poll",
          timeoutMs: POLL_MS,
          env: childEnv(home),
        },
        { clock: realClock, logger: new MemoryLogger(realClock), onSpawn: recordChild },
      );
      if (!res.ok) throw new Error(res.error.kind);
      expect(res.value.stdout.trim()).toBe("exit 0");
      return res.value;
    };
    const timings = () => logRecords(log, "tick_timing").map(({ at: _at, ...r }) => r);
    const beats = () => {
      const s = Store.open(db, new FakeClock(NOW));
      if (!s.ok) throw new Error(s.error.kind);
      try {
        return {
          beats: s.value.eventsOfKind("tick.beat").map((e) => e.id),
          stored: s.value.eventsOfKind("tick.timing").length,
        };
      } finally {
        s.value.close();
      }
    };

    /**
     * The worker's exit is the event that ends its pass: no writer is left afterwards, so the
     * store holds the beat or never will. A missing beat names its cause.
     */
    const expectBeats = (n: number) => {
      if (beats().beats.length >= n) return;
      const skipped = openedEvents("tick.skipped");
      const paused = logRecords(log, "tick_disk_pause").length;
      throw new Error(`fewer than ${n} beats; tick.skipped ${skipped}, disk pauses ${paused}`);
    };
    const openedEvents = (kind: string) => {
      const s = Store.open(db, new FakeClock(NOW));
      if (!s.ok) throw new Error(s.error.kind);
      try {
        return s.value.eventsOfKind(kind).length;
      } finally {
        s.value.close();
      }
    };

    await poll("A-1", 120, NOW);
    expectBeats(1);
    const first = timings();
    const [beat1] = beats().beats;
    expect(first.every((r) => r.beat === beat1)).toBe(true);
    expect(first.filter((r) => r.call === "tracker.card")).toEqual([
      { kind: "tick_timing", beat: beat1, card: "A-1", call: "tracker.card", elapsed_ms: 120 },
    ]);

    await poll("B-2", 340, NOW + 3_600_000);
    expectBeats(2);
    const after = beats();
    expect(after.beats).toHaveLength(2);
    expect(after.stored).toBe(0);
    const beat2 = after.beats[1];
    const all = timings();
    expect(all.slice(0, first.length)).toEqual(first);
    const second = all.slice(first.length);
    expect(second.every((r) => r.beat === beat2)).toBe(true);
    // The second poll reads B-2, and the cache audit re-reads the oldest cached card, A-1.
    expect(second.filter((r) => r.call === "tracker.card")).toEqual([
      { kind: "tick_timing", beat: beat2, card: "B-2", call: "tracker.card", elapsed_ms: 340 },
      { kind: "tick_timing", beat: beat2, card: "A-1", call: "tracker.card", elapsed_ms: 340 },
    ]);

    const report = readAudit([db, log]);
    expect(report.code).toBe(0);
    expect(report.out).toContain("passes found: 2");
    expect(report.out).toContain(
      `pass ${beat1}: reads 1; read_ms 120\n  by card: A-1x1\n  read more than once: none\n`,
    );
    expect(report.out).toContain(
      `pass ${beat2}: reads 2; read_ms 680\n  by card: B-2x1 A-1x1\n  read more than once: none\n`,
    );
  },
  2 * POLL_MS + 5_000,
);
