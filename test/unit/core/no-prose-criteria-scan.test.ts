import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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

const REMOVED = [
  "criterionLines",
  "typedCriterion",
  "leadingTags",
  "labelledValue",
  "valuesOf",
  "criterionLabelError",
  "acceptanceSection",
  "parseCriteria",
];
const CRITERIA_PATTERN = "const CRITERIA =";

function removedIn(file: string): string[] {
  const text = readFileSync(file, "utf8");
  // sessions/guard.ts has its own unrelated `valuesOf` over shell scopes.
  const skip = file.endsWith("sessions/guard.ts") ? "valuesOf" : "";
  const named = REMOVED.filter((n) => n !== skip && new RegExp(`\\b${n}\\b`).test(text));
  const found = text.includes(CRITERIA_PATTERN) ? [...named, "CRITERIA"] : named;
  return found.map((n) => `${file}: ${n}`);
}

describe("no prose parser of criteria", () => {
  test("no file under src names a removed parser or the CRITERIA pattern", () => {
    const hits = files(join(root, "src"), /\.ts$/).flatMap(removedIn);
    expect(hits).toEqual([]);
  });
});
