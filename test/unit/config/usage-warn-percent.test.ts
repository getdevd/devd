import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

function load(warn: number) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ usage: { weekly_limit: 1000, warn_percent: warn } }));
  return loadConfig(file);
}

test("usage.warn_percent keeps 1, 80 and 99", () => {
  for (const w of [1, 80, 99]) {
    const c = load(w);
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.value.usage?.warn_percent).toBe(w);
  }
});

test("usage.warn_percent refuses 0, 100 and 1.5", () => {
  for (const w of [0, 100, 1.5]) expect(load(w).ok).toBe(false);
});
