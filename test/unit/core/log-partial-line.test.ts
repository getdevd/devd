import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { JsonlFileLogger, LogRecord } from "../../../src/core/log.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("after a write that left half a record, the next record starts on its own line and parses", () => {
  const path = join(tempDir(), "logs", "devd.log");
  const logger = new JsonlFileLogger(path, new FakeClock(5));
  logger.log({ kind: "telemetry_prune", deleted: 3 });
  const whole = JSON.stringify({ at: 6, kind: "telemetry_prune", deleted: 4 });
  appendFileSync(path, whole.slice(0, whole.length / 2));
  logger.log({ kind: "tick_timing", beat: 9, card: "A-1", call: "tracker.card", elapsed_ms: 12 });
  logger.log({ kind: "telemetry_prune", deleted: 1 });
  const lines = readFileSync(path, "utf8").split("\n");
  expect(lines).toHaveLength(5);
  expect(lines[1]).toBe(whole.slice(0, whole.length / 2));
  expect(lines[4]).toBe("");
  for (const i of [0, 2, 3]) {
    const { at, ...record } = JSON.parse(lines[i] ?? "");
    expect(at).toBe(5);
    expect(LogRecord.safeParse(record).success).toBe(true);
  }
  expect(JSON.parse(lines[2] ?? "")).toEqual({
    at: 5,
    kind: "tick_timing",
    beat: 9,
    card: "A-1",
    call: "tracker.card",
    elapsed_ms: 12,
  });
});

test("the new log records are strict: an extra field fails the schema", () => {
  const base = { kind: "tick_timing", beat: null, card: "A", call: "tell", elapsed_ms: 1 };
  expect(LogRecord.safeParse(base).success).toBe(true);
  expect(LogRecord.safeParse({ ...base, extra: 1 }).success).toBe(false);
  expect(LogRecord.safeParse({ kind: "telemetry_prune", deleted: 2, extra: 1 }).success).toBe(
    false,
  );
});
