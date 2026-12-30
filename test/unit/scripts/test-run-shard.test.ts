/**
 * The split of `scripts/test-run.sh --shard=K/N` lives in scripts/shard.ts, which the runner calls
 * for the validation of K/N and for the files of each part.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseShard, pickShard } from "../../../scripts/shard.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const rows: { file: string }[] = JSON.parse(
  readFileSync(join(REPO_ROOT, "test/integration/manifest.json"), "utf8"),
);
const files = rows.map((r) => `test/integration/${r.file}`);

describe("test-run.sh --shard", () => {
  test("the eight parts hold every integration file exactly once", () => {
    expect(files.length).toBeGreaterThan(8);
    const seen: string[] = [];
    for (let k = 1; k <= 8; k++) {
      const part = pickShard(files, k, 8);
      expect(part.length).toBeGreaterThanOrEqual(Math.floor(files.length / 8));
      seen.push(...part);
    }
    expect(seen.length).toBe(files.length);
    expect([...seen].sort()).toEqual([...files].sort());
  });

  test("part K holds every Nth file from the Kth", () => {
    const list = ["a", "b", "c", "d", "e"];
    expect(pickShard(list, 1, 2)).toEqual(["a", "c", "e"]);
    expect(pickShard(list, 2, 2)).toEqual(["b", "d"]);
    expect(pickShard(list, 3, 3)).toEqual(["c"]);
  });

  test("0/8, 9/8 and x are refused; 1/8 to 8/8 are accepted", () => {
    for (const bad of ["0/8", "9/8", "x", "", "1/0", "1/8/2", "-1/8"]) {
      expect(parseShard(bad)).toBeNull();
    }
    for (let k = 1; k <= 8; k++) expect(parseShard(`${k}/8`)).toEqual({ k, n: 8 });
  });

  test("the runner calls scripts/shard.ts for both steps and writes no stamp for a shard", () => {
    const script = readFileSync(join(REPO_ROOT, "scripts/test-run.sh"), "utf8");
    expect(script.match(/bun scripts\/shard\.ts/g)?.length).toBe(2);
    expect(script).toMatch(/--without-systemd\|--shard=\*\) stamp=0/);
  });
});
