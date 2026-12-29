import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

type UsageModule = typeof import("../../../src/metrics/usage.ts");

async function load(): Promise<UsageModule> {
  const mod = await import("../../../src/metrics/usage.ts").catch(() => null);
  expect(mod?.attribute).toBeDefined();
  if (mod === null) throw new Error("src/metrics/usage.ts does not load");
  return mod;
}

const seg = (role: string | null, card_id: string | null, tokens: number, started_at = 0) => ({
  role,
  card_id,
  tokens,
  started_at,
});

describe("token attribution", () => {
  test("splits direct, coordination and unattributed; the three sum to the total", async () => {
    const { attribute } = await load();
    const a = attribute([
      seg("engineer", "A-1", 100),
      seg("em", "B-2", 50),
      seg("em", null, 30),
      seg("tl", null, 20),
      seg(null, null, 10),
    ]);
    expect(Object.fromEntries(a.direct)).toEqual({ "A-1": 100, "B-2": 50 });
    expect(a.directTotal).toBe(150);
    expect(a.coordination).toBe(50);
    expect(a.unattributed).toBe(10);
    expect(a.total).toBe(210);
  });
});

describe("week share", () => {
  test("250,000 of 1,000,000 is 25 %", async () => {
    const { weekShare } = await load();
    expect(weekShare(250_000, 1_000_000)).toBe(25);
  });

  test("no limit gives null", async () => {
    const { weekShare } = await load();
    expect(weekShare(250_000, undefined)).toBeNull();
  });

  test("a limit of 0, -5 or abc is refused naming usage.weekly_limit", () => {
    for (const bad of [0, -5, "abc"]) {
      const dir = tempDir();
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "config.json");
      writeFileSync(path, JSON.stringify({ usage: { weekly_limit: bad } }));
      const res = loadConfig(path);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.error.kind).toBe("invalid");
      if (res.error.kind === "invalid")
        expect(res.error.problems.map((p) => p.key)).toContain("usage.weekly_limit");
    }
    const ok = join(tempDir(), "config.json");
    writeFileSync(ok, JSON.stringify({ usage: { weekly_limit: 1_000_000 } }));
    expect(loadConfig(ok).ok).toBe(true);
  });
});

describe("UTC week of a segment", () => {
  test("Sunday 23:59:59 and Monday 00:00:00 are different weeks; a crossing segment stays in its start week", async () => {
    const { weekStart, inWindow } = await load();
    const sun = Date.UTC(2026, 9, 18, 23, 59, 59);
    const mon = Date.UTC(2026, 9, 19, 0, 0, 0);
    expect(new Date(weekStart(sun)).toISOString()).toBe("2026-10-12T00:00:00.000Z");
    expect(weekStart(mon)).toBe(mon);
    expect(weekStart(sun)).not.toBe(weekStart(mon));
    const crossing = seg("engineer", "A-1", 5, Date.UTC(2026, 9, 18, 23));
    expect(inWindow([crossing], weekStart(sun), weekStart(mon))).toHaveLength(1);
    expect(inWindow([crossing], mon, mon + 1000)).toHaveLength(0);
  });
});

describe("coordination per landed card", () => {
  test("divides by landings in [start, end); null with none", async () => {
    const { coordinationPerLanded } = await load();
    expect(coordinationPerLanded(50, [100, 150], 100, 200)).toBe(25);
    expect(coordinationPerLanded(50, [], 100, 200)).toBeNull();
    // one at the window start is in; one at the window end is out
    expect(coordinationPerLanded(50, [100, 200], 100, 200)).toBe(50);
    expect(coordinationPerLanded(50, [200], 100, 200)).toBeNull();
  });
});
