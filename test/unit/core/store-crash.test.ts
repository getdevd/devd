import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("the crash counters in the store", () => {
  const open = () => {
    const s = Store.open(join(tempDir(), "d.db"), new FakeClock(5_000));
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };

  test("recordCrashTell stores one message for one session", () => {
    const s = open();
    expect(s.recordCrashTell("s1", "owner", "x")).toBe(true);
    expect(s.recordCrashTell("s1", "owner", "x")).toBe(false);
    expect(s.messagesOf(["em"])).toHaveLength(1);
    expect(s.recordCrashTell("s2", "owner", "y")).toBe(true);
    s.close();
  });

  test("crashResumes counts crash events only", () => {
    const s = open();
    s.recordAutoResume("s1", "message");
    expect(s.crashResumes("s1")).toBe(0);
    s.recordAutoResume("s1", "crash");
    s.recordAutoResume("s2", "crash");
    expect(s.crashResumes("s1")).toBe(1);
    s.close();
  });
});
