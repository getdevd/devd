/** `devd config set` for release.staging_command and release.after_commits, and the after_commits default. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);
const BASE = { lint: ["l"], test: ["t"], test_report: "r.xml" };

function world() {
  const repo = tempDir();
  const home = homeWith({ projects: { devd: { repo } } });
  mkdirSync(join(home, ".devd", "locks"));
  mkdirSync(join(repo, ".devd"));
  const file = join(repo, ".devd", "config.json");
  writeFileSync(file, JSON.stringify(BASE));
  return { home, file };
}
const set = (w: ReturnType<typeof world>, key: string, value: string) =>
  run(["config", "set", "--project", "devd", key, value], {
    home: w.home,
    clock,
    env: { DEVD_ROLE: "tl" },
  });
const stored = (w: ReturnType<typeof world>) => JSON.parse(readFileSync(w.file, "utf8"));

describe("release.after_commits", () => {
  test("a set value is stored in the repo config", async () => {
    const w = world();
    const r = await set(w, "release.after_commits", "5");
    expect(r.code).toBe(0);
    expect(stored(w).release.after_commits).toBe(5);
  });

  test("0 and a non-number are refused and change nothing", async () => {
    const w = world();
    await set(w, "release.after_commits", "5");
    const before = readFileSync(w.file, "utf8");
    for (const bad of ["0", "abc"]) {
      const r = await set(w, "release.after_commits", bad);
      expect(r.code).not.toBe(0);
      expect(readFileSync(w.file, "utf8")).toBe(before);
    }
  });

  test("an unset value parses as 3", () => {
    expect(RepoConfig.parse(BASE).release.after_commits).toBe(3);
    expect(RepoConfig.parse({ ...BASE, release: { mode: "auto" } }).release.after_commits).toBe(3);
  });
});

describe("release.staging_command", () => {
  test("an array of strings is stored", async () => {
    const w = world();
    const r = await set(w, "release.staging_command", '["echo","ok"]');
    expect(r.code).toBe(0);
    expect(stored(w).release.staging_command).toEqual(["echo", "ok"]);
  });

  test("a value that is not an array of strings is refused and changes nothing", async () => {
    const w = world();
    const before = readFileSync(w.file, "utf8");
    for (const bad of ['"echo ok"', "[1,2]", "[]", "{}"]) {
      const r = await set(w, "release.staging_command", bad);
      expect(r.code).not.toBe(0);
      expect(readFileSync(w.file, "utf8")).toBe(before);
    }
  });
});
