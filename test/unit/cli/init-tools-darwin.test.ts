import { expect, test } from "bun:test";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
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

for (const tool of ["shellcheck", "gitleaks"]) {
  test(`init on darwin exits 10 and names a missing ${tool}`, async () => {
    const r = await runInit({ os: "darwin", missing: [tool] });
    expect(r.code).toBe(10);
    expect(r.out.split("\n")).toContain(`${tool} is missing: brew install ${tool}`);
  });
}
