import { describe, expect, test } from "bun:test";
import { world } from "../../helpers/tick-spawn-world.ts";

describe("strict remote TL checks through the real worker protocol", () => {
  test.each([
    "inactive",
    "unknown",
    "pane",
    "old",
    "malformed",
    "error",
    "timeout",
    "unknown-after-grace",
  ])("%s never starts an Engineer", async (kind) => {
    const t = await world();
    t.remoteTl("p1");
    if (kind === "inactive" || kind === "unknown") t.probeState.unit = kind;
    if (kind === "error" || kind === "timeout") t.probeState.failure = kind;
    if (kind === "unknown-after-grace") {
      t.w.clock.advance(60_001);
      t.probeState.unit = "unknown";
    }
    if (kind === "pane") t.probeState.pane = false;
    if (kind === "old") t.probeState.reply = "old";
    if (kind === "malformed") t.probeState.reply = "malformed";
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    expect((await t.tick()).code).toBe(0);
    expect(t.spawnArgs).toEqual([]);
    expect(t.starts).toEqual([]);
    expect(t.reservations).toEqual([]);
    expect(t.rows().filter((r) => r.role === "engineer")).toEqual([]);
    expect(t.acts()).toEqual([]);
    expect(t.mutations()).toEqual([]);
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs).toEqual([]);
  });
});

describe("strict macOS TL checks through the real worker protocol", () => {
  test.each(["live", "process-gone", "pane-gone", "wrong-attempt", "wrong-session"])(
    "%s uses process and pane evidence",
    async (kind) => {
      const t = await world();
      t.remoteTl("p2", true);
      if (kind === "process-gone") t.probeState.process = false;
      if (kind === "pane-gone") t.probeState.pane = false;
      if (kind === "wrong-attempt") t.probeState.secret = "34".repeat(32);
      if (kind === "wrong-session") t.probeState.sessionId = "another-session";
      expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
      expect((await t.tick()).code).toBe(0);
      expect(t.starts).toEqual(kind === "live" ? ["B-1"] : []);
      expect(t.reservations).toEqual(t.starts);
      expect(t.h.runner.specs).toEqual([]);
      expect(t.w.fake.specs.every((s) => s.target.role === "engineer")).toBe(true);
      expect(t.observations[0]?.cmd).toBe("ps");
      if (kind !== "live") {
        expect(t.spawnArgs).toEqual([]);
        expect(t.rows().filter((r) => r.role === "engineer")).toEqual([]);
        expect(t.mutations()).toEqual([]);
        expect(t.acts()).toEqual([]);
      }
    },
  );
});
