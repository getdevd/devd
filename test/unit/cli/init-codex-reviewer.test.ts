import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Runs `devd init` with a fake runner on `os` where the named tools are missing. */
async function runInit(opts: {
  os: "linux" | "darwin";
  missing: readonly string[];
  home?: string;
}): Promise<{ code: number; out: string; home: string }> {
  const runner: InitRunner = {
    os: opts.os,
    has: (t) => !opts.missing.includes(t),
    claudeLoggedIn: async () => true,
    run: async (argv) =>
      argv[0] === "gh" && argv[1] === "api"
        ? { code: 0, stdout: '{"permissions":{"push":true}}' }
        : { code: 0, stdout: "x" },
  };
  const home = opts.home ?? tempDir();
  acceptBypassMode(home);
  let out = "";
  const base = depsFor(
    { home, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (out += isSchedulerText(t) ? "" : t),
    () => {},
  );
  const deps: CliDeps = { ...base, ...schedulerDeps([], null), initRunner: runner };
  const { initCommand } = await import("../../../src/cli/init.ts");
  const code = await initCommand([], deps);
  return { code, out, home };
}

test("a missing codex is reported when a review kind uses it first", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ reviewers: { default: [{ tool: "codex" }] } }),
  );
  const r = await runInit({ os: "linux", missing: ["codex"], home });
  expect(r.code).toBe(10);
  expect(r.out).toMatch(/^codex is missing: .+$/m);
});

test("a missing codex is not reported when no reviewer is codex", async () => {
  const r = await runInit({ os: "linux", missing: ["codex"] });
  expect(r.code).toBe(0);
  expect(r.out).not.toContain("codex");
});
