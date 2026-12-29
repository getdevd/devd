import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("SweepDeps has no readyTrackerCards key", () => {
  const src = readFileSync("src/machines/sweep.ts", "utf8");
  const type = src.slice(src.indexOf("export type SweepDeps"), src.indexOf("type Save"));
  expect(type).toContain("readonly config");
  expect(type).not.toContain("readyTrackerCards");
});

test("no caller of the sweep passes readyTrackerCards", () => {
  const callers = [...files("src"), ...files("scripts")].filter((f) => {
    const t = readFileSync(f, "utf8");
    return t.includes("sweepMachines") && /readyTrackerCards\s*[:,(]/.test(t);
  });
  expect(callers).toEqual([]);
});
