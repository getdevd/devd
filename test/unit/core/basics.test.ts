import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId, MessageId, SessionId } from "../../../src/core/ids.ts";
import { describeLockError } from "../../../src/core/locks.ts";
import { JsonlFileLogger, LogRecord } from "../../../src/core/log.ts";
import { describeRunError } from "../../../src/core/run.ts";
import { describeStoreError } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("branded ids", () => {
  test("each id parses at the boundary", () => {
    expect(CardId.parse("card-1")).toBe(CardId.parse("card-1"));
    expect(LinearId.parse("MOX-42")).toBe(LinearId.parse("MOX-42"));
    expect(SessionId.parse("5f2c")).toBe(SessionId.parse("5f2c"));
    expect(MessageId.parse("m1")).toBe(MessageId.parse("m1"));
    expect(LinearId.safeParse("not an id").success).toBe(false);
    expect(CardId.safeParse("").success).toBe(false);
  });

  // That ids from different systems cannot be mixed is a compile-time guarantee: the
  // type-check fixture test/types/branded-ids.fixture.ts proves it under the lint gate.
  test("a brand exists only at compile time: at run time a parsed id is its plain string", () => {
    const card = CardId.parse("card-1");
    expect(typeof card).toBe("string");
    expect(card).toBe(CardId.parse("card-1"));
    expect(SessionId.parse("s")).toBe(SessionId.parse("s"));
  });
});

describe("fake clock", () => {
  test("timers fire in order only when time is advanced, and can be cancelled", () => {
    const clock = new FakeClock(100);
    const fired: string[] = [];
    clock.timer(50, () => fired.push(`a@${clock.now()}`));
    const cancel = clock.timer(20, () => fired.push("cancelled"));
    clock.timer(10, () => fired.push(`b@${clock.now()}`));
    cancel();
    clock.advance(9);
    expect(fired).toEqual([]);
    clock.advance(41);
    expect(fired).toEqual(["b@110", "a@150"]);
    expect(clock.now()).toBe(150);
  });

  test("sleep moves virtual time without waiting", async () => {
    const clock = new FakeClock(0);
    await clock.sleep(3_600_000);
    expect(clock.now()).toBe(3_600_000);
  });
});

describe("structured log", () => {
  test("the file logger writes one parseable JSON line per record, stamped by the clock", () => {
    const path = join(tempDir(), "log", "devd.jsonl");
    const logger = new JsonlFileLogger(path, new FakeClock(7));
    logger.log({ kind: "message", level: "info", text: "hello" });
    logger.log({
      kind: "process",
      executable: "git",
      purpose: "p",
      exit_code: 1,
      timed_out: false,
      duration_ms: 3,
      truncated: false,
    });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      const { at, ...record } = JSON.parse(l);
      expect(at).toBe(7);
      expect(LogRecord.safeParse(record).success).toBe(true);
    }
  });
});

describe("typed errors read as plain text", () => {
  test("each error kind has a message", () => {
    expect(describeRunError({ kind: "no-timeout" })).toContain("without a timeout");
    expect(describeRunError({ kind: "invalid-request", detail: "x" })).toContain("invalid");
    expect(describeRunError({ kind: "spawn-failed", executable: "gh", detail: "ENOENT" })).toBe(
      "could not start gh: ENOENT",
    );
    expect(describeStoreError({ kind: "schema-too-new", found: 9, supported: 2 })).toContain(
      "version 9",
    );
    expect(describeStoreError({ kind: "open-failed", detail: "x" })).toContain("could not open");
    expect(
      describeLockError({
        kind: "held",
        path: "/l",
        holderPid: 12,
        holderLabel: null,
        holderSinceMs: null,
        waitedMs: 5,
      }),
    ).toContain("pid 12");
  });
});
