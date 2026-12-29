import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Runs `devd repo add --project p` over a home that already holds `seed`; returns the new config. */
async function addWith(seed: Record<string, unknown> | null) {
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(root, "bun.lock"), "");
  mkdirSync(join(root, ".git"));
  const home = tempDir();
  const file = join(home, ".devd", "config.json");
  if (seed !== null) {
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(file, JSON.stringify(seed));
  }
  const deps = {
    ...depsFor(
      { home, clock: new FakeClock() },
      () => {},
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
  const { repoCommand } = await import("../../../src/cli/repo-add.ts");
  const code = await repoCommand(
    ["add", root, "--default-branch", "main", "--overwrite", "--project", "p"],
    deps,
  );
  expect(code).toBe(0);
  return JSON.parse(readFileSync(file, "utf8"));
}

test("a standalone config gets auto_spawn and start_without_tl", async () => {
  const cfg = await addWith(null);
  expect(cfg.tick).toEqual({ auto_spawn: true, start_without_tl: true });
});

test("a config with hq leaves start_without_tl unset", async () => {
  const cfg = await addWith({ hq: { host: "h", user: "u", key: "/k" } });
  expect(cfg.tick.auto_spawn).toBe(true);
  expect(cfg.tick.start_without_tl).toBeUndefined();
});

test("a config with machines leaves start_without_tl unset", async () => {
  const cfg = await addWith({
    machines: { w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" } } },
  });
  expect(cfg.tick.auto_spawn).toBe(true);
  expect(cfg.tick.start_without_tl).toBeUndefined();
});
