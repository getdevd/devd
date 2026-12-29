import { expect, test } from "bun:test";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MISSING = ["git", "tmux", "gh", "strace", "bwrap", "socat", "shellcheck"];

/** Runs `devd init` on Linux where `MISSING` tools are absent, with the named package managers. */
async function runInit(managers: readonly string[]): Promise<{ code: number; out: string }> {
  const runner: InitRunner = {
    os: "linux",
    has: (t) =>
      managers.includes(t) ? true : !MISSING.includes(t) && t !== "apt-get" && t !== "dnf",
    claudeLoggedIn: async () => true,
    run: async (argv) =>
      argv[0] === "gh" && argv[1] === "api"
        ? { code: 0, stdout: '{"permissions":{"push":true}}' }
        : { code: 0, stdout: "x" },
  };
  let out = "";
  const base = depsFor(
    { home: tempDir(), clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (out += isSchedulerText(t) ? "" : t),
    () => {},
  );
  const deps: CliDeps = { ...base, ...schedulerDeps([], null), initRunner: runner };
  return { code: await initCommand([], deps), out };
}

const fixes = (out: string) => out.split("\n").filter((l) => /^(install |\w+ is missing)/.test(l));

test("with dnf and no apt-get every fix line uses sudo dnf install -y", async () => {
  const r = await runInit(["dnf"]);
  expect(r.code).toBe(10);
  expect(r.out).not.toContain("apt-get");
  const lines = fixes(r.out).filter((l) => /\binstall(ed)? /.test(l) || l.includes(" is missing"));
  for (const tool of ["git", "tmux", "gh", "strace"]) {
    expect(r.out).toContain(`install ${tool}: sudo dnf install -y ${tool}`);
  }
  expect(r.out).toContain("install sandbox bwrap: sudo dnf install -y bubblewrap");
  expect(r.out).toContain("install sandbox socat: sudo dnf install -y socat");
  expect(lines.length).toBeGreaterThan(0);
});

test("shellcheck's fix command is exactly sudo dnf install -y ShellCheck", async () => {
  const r = await runInit(["dnf"]);
  expect(r.out.split("\n")).toContain("shellcheck is missing: sudo dnf install -y ShellCheck");
});

test("with apt-get present the lines are the ones of today", async () => {
  const r = await runInit(["apt-get", "dnf"]);
  expect(r.out).toContain("install git: sudo apt-get install -y git");
  expect(r.out).toContain("shellcheck is missing: sudo apt-get install -y shellcheck");
  expect(r.out).toContain("install sandbox bwrap: sudo apt-get install -y bubblewrap");
  expect(r.out).not.toContain("dnf");
});
