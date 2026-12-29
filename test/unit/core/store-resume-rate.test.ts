import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("the resume rate in the store", () => {
  const open = () => {
    const clock = new FakeClock(10_000);
    const s = Store.open(join(tempDir(), "d.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    return { s: s.value, clock };
  };

  test("autoResumesSince and lastAutoResumeAt count one session and cause", () => {
    const { s, clock } = open();
    expect(typeof s.lastAutoResumeAt).toBe("function");
    expect(s.lastAutoResumeAt("a")).toBeNull();
    s.recordAutoResume("a", "message");
    clock.advance(1_000);
    s.recordAutoResume("a", "crash");
    s.recordAutoResume("b", "message");
    clock.advance(1_000);
    s.recordAutoResume("a", "message");
    expect(s.autoResumesSince("a", "message", 0)).toBe(2);
    expect(s.autoResumesSince("a", "message", 10_000)).toBe(1);
    expect(s.autoResumesSince("a", "crash", 0)).toBe(1);
    expect(s.autoResumesSince("a", "message", 12_000)).toBe(0);
    expect(s.lastAutoResumeAt("a")).toBe(12_000);
    expect(s.lastAutoResumeAt("b")).toBe(11_000);
  });

  test("recordResumeRateTell stores one tell for each episode", () => {
    const { s } = open();
    expect(typeof s.recordResumeRateTell).toBe("function");
    expect(s.recordResumeRateTell("a", "owner", "x")).toBe(true);
    expect(s.recordResumeRateTell("a", "owner", "x")).toBe(false);
    expect(s.messagesOf(["em"])).toHaveLength(1);
    s.recordAutoResume("a", "message");
    expect(s.recordResumeRateTell("a", "owner", "x")).toBe(true);
    expect(s.messagesOf(["em"])).toHaveLength(2);
    expect(s.recordResumeRateTell("b", "owner", "x")).toBe(true);
  });
});
