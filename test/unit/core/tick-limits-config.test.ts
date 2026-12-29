import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeConfigError, loadConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEYS = [
  "pass_budget_ms",
  "reads_per_pass",
  "tells_per_pass",
  "groom_ms",
  "groom_reads",
  "slow_stages_ms",
  "rows_budget_ms",
  "tracker_reserve_ms",
  "stage_reserve_ms",
];
function load(tick: Record<string, unknown>) {
  const path = join(tempDir(), "config.json");
  writeFileSync(path, JSON.stringify({ tick }));
  return loadConfig(path);
}
const why = (r: ReturnType<typeof load>) => (r.ok ? "" : describeConfigError(r.error));

describe("tick limit keys", () => {
  test("a positive integer is accepted", () => {
    for (const k of KEYS)
      expect(load(k === "pass_budget_ms" ? { [k]: 200000 } : { [k]: 5 }).ok).toBe(true);
  });
  test("0, -1, 1.5, a string and true are refused with the key named", () => {
    for (const k of KEYS)
      for (const bad of [0, -1, 1.5, "30", true]) {
        const r = load({ [k]: bad });
        expect(r.ok).toBe(false);
        expect(why(r)).toContain(`tick.${k}`);
      }
  });
  test("rows plus stage reserve over the pass budget is refused with the three values", () => {
    const r = load({ rows_budget_ms: 140000, stage_reserve_ms: 15000 });
    expect(r.ok).toBe(false);
    expect(why(r)).toContain("140000");
    expect(why(r)).toContain("15000");
    expect(why(r)).toContain("150000");
    expect(
      load({ rows_budget_ms: 140000, stage_reserve_ms: 15000, pass_budget_ms: 160000 }).ok,
    ).toBe(true);
  });
});
