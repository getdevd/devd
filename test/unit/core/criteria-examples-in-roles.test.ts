import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describeCriteriaError, readCriteria } from "../../../src/core/card-criteria.ts";

const root = join(import.meta.dir, "../../..");

function files(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path, ext));
    else if (ext.test(name)) out.push(path);
  }
  return out;
}

describe("criteria examples in the writer files", () => {
  test("every criteria example under roles and plugin passes readCriteria", () => {
    const bad: string[] = [];
    let seen = 0;
    const dirs = [join(root, "roles"), join(root, "plugin")];
    for (const file of dirs.flatMap((d) => files(d, /\.md$/))) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)\n```/g)) {
        const block = m[1] ?? "";
        if (!/^## Acceptance criteria\s*$/im.test(block)) continue;
        seen += 1;
        const got = readCriteria(block);
        if (!got.ok) bad.push(`${file}: ${describeCriteriaError(got.error)}`);
      }
    }
    expect(bad).toEqual([]);
    expect(seen).toBeGreaterThan(0);
  });
});
