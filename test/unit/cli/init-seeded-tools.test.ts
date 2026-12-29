import { expect, test } from "bun:test";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import * as store from "../../../src/core/store.ts";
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

const SYSTEMS: readonly InitRunner["os"][] = ["darwin", "linux"];
const SEEDED: readonly string[] = store.SEEDED_TOOLS ?? [];

for (const os of SYSTEMS) {
  test(`every seeded tool but codex has a check and a fix line in init on ${os}`, async () => {
    expect(SEEDED).toContain("shellcheck");
    for (const tool of SEEDED.filter((t) => t !== "codex")) {
      const r = await runInit({ os, missing: [tool] });
      expect(r.code, tool).toBe(10);
      expect(r.out, tool).toMatch(new RegExp(`^(install ${tool}|${tool} is missing): .+$`, "m"));
    }
  });
}
