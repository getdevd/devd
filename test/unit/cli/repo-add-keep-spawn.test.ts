import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

function bunRepo() {
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(root, "bun.lock"), "");
  mkdirSync(join(root, ".git"));
  return root;
}
const homeCfg = (home: string) => join(home, ".devd", "config.json");
const readHome = (home: string) => JSON.parse(readFileSync(homeCfg(home), "utf8"));

async function add(root: string, home: string) {
  const out: string[] = [];
  const deps = {
    ...depsFor(
      { home, clock: new FakeClock() },
      (t) => out.push(t),
      () => {},
    ),
    cwd: root,
    repoAdd: {
      isTTY: () => false,
      gate: async (_r: string, c: { test_report?: string | undefined }) => {
        mkdirSync(join(root, ".devd"), { recursive: true });
        writeFileSync(join(root, c.test_report ?? ""), "<testsuites/>");
        return { ok: true, detail: "" };
      },
    },
  };
  const mod = await import("../../../src/cli/repo-add.ts").catch(() => null);
  expect(mod?.repoCommand).toBeDefined();
  const code = await mod?.repoCommand(
    ["add", root, "--default-branch", "main", "--overwrite", "--project", "p"],
    deps,
  );
  return { code: code ?? -1, out: out.join("") };
}

test("a hand-set false global auto_spawn stays false and is named", async () => {
  const root = bunRepo();
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(homeCfg(home), JSON.stringify({ tick: { auto_spawn: false } }));
  const r = await add(root, home);
  expect(r.code).toBe(0);
  expect(readHome(home).tick.auto_spawn).toBe(false);
  expect(readHome(home).projects.p.repo).toBe(root);
  expect(r.out.split("\n")).toContain("auto spawn is off: tick.auto_spawn is false");
});

test("a second run keeps the project fields and the hand-set false values", async () => {
  const root = bunRepo();
  const home = tempDir();
  await add(root, home);
  const first = readHome(home).projects.p;
  const cfg = readHome(home);
  cfg.projects.p.tick = { auto_spawn: false };
  cfg.tick.auto_spawn = false;
  writeFileSync(homeCfg(home), JSON.stringify(cfg));
  const r = await add(root, home);
  expect(r.code).toBe(0);
  const after = readHome(home);
  expect({ ...after.projects.p, tick: undefined }).toEqual({ ...first, tick: undefined });
  expect(after.projects.p.tick.auto_spawn).toBe(false);
  expect(after.tick.auto_spawn).toBe(false);
  const i = r.out.indexOf("already registered");
  expect(i).toBeGreaterThanOrEqual(0);
  expect(r.out.indexOf("auto spawn is off: tick.auto_spawn is false")).toBeGreaterThan(i);
});
