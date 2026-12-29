/**
 * A card worktree under `.devd/worktrees/` has its own `biome.json`. Biome fails on
 * that nested root configuration, so a clone that holds a worktree fails lint unless
 * `.devd` is excluded from the files biome walks.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

test("biome.json excludes .devd from files.includes", () => {
  const config = JSON.parse(readFileSync(join(ROOT, "biome.json"), "utf8"));
  expect(config.files.includes).toContain("!.devd");
});
