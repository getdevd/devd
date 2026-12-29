/**
 * @swc/core from 1.16.12 ships its native addon as a "carrier" that unpacks itself on
 * first load and refuses when an ancestor of its cache dir is not owned by the user.
 * In the Engineer sandbox's user namespace `/` and `/home` show as `nobody`, so the
 * addon fails to load: the test-hygiene lint fails, and dependency-cruiser falls back
 * to a parser that reads no TypeScript and passes without checking anything.
 * 1.16.2 is the last release whose addon loads directly. It stays pinned exactly, in
 * package.json and in every @swc/core package of the lockfile.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const LAST_WITHOUT_CARRIER = [1, 16, 2];

/** -1, 0 or 1 as `version` is older than, equal to or newer than 1.16.2. */
function compare(version: string): number {
  return version
    .split(".")
    .map(Number)
    .reduce((acc, part, i) => acc || Math.sign(part - (LAST_WITHOUT_CARRIER[i] ?? 0)), 0);
}

test("package.json pins @swc/core exactly, no newer than 1.16.2", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const spec: string = pkg.devDependencies["@swc/core"];
  expect(spec).toMatch(/^\d+\.\d+\.\d+$/);
  expect(compare(spec)).toBeLessThanOrEqual(0);
});

test("every @swc/core package in bun.lock resolves no newer than 1.16.2", () => {
  const lock = readFileSync(join(ROOT, "bun.lock"), "utf8");
  const locked = [...lock.matchAll(/"(@swc\/core(?:-[\w-]+)?)@(\d+\.\d+\.\d+)"/g)].map(
    ([, name, version]) => ({ name, version }),
  );
  expect(locked.map((l) => l.name)).toContain("@swc/core");
  expect(locked.map((l) => l.name)).toContain("@swc/core-linux-x64-gnu");
  expect(locked.filter((l) => compare(l.version ?? "") > 0)).toEqual([]);
});
