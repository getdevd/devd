import { expect, test } from "bun:test";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { isSchedulerText, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function run(probe: number, os: "linux" | "darwin" = "linux") {
  const argvs: string[][] = [];
  const runner: InitRunner = {
    os,
    has: () => true,
    claudeLoggedIn: async () => true,
    run: async (argv) => {
      argvs.push([...argv]);
      if (argv[0] === "sh") return { code: probe, stdout: "" };
      return argv[0] === "gh" && argv[1] === "api"
        ? { code: 0, stdout: '{"permissions":{"push":true}}' }
        : { code: 0, stdout: "x" };
    },
  };
  let out = "";
  const base = depsFor(
    { home: tempDir(), clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => (out += isSchedulerText(t) ? "" : t),
    () => {},
  );
  const deps: CliDeps = { ...base, ...schedulerDeps([], null), initRunner: runner };
  const mod = await import("../../../src/cli/init.ts").catch(() => null);
  expect(mod?.initCommand).toBeDefined();
  const code = await (mod?.initCommand ?? (async () => -1))([], deps);
  return { out, code, argvs };
}

const FORBIDDEN = ["npx", "npm", "bun", "apt-get", "curl"];

test("init reports a missing browser with a pinned user-level fix and exits 10", async () => {
  const r = await run(1);
  const lines = r.out.split("\n");
  expect(lines).toContain("browser: missing");
  const fix = lines.filter((l) => l.startsWith("install browser: "));
  expect(fix).toHaveLength(1);
  expect(fix[0]).toMatch(/playwright@\d+\.\d+\.\d+ /);
  expect(fix[0]).not.toContain("sudo");
  expect(r.code).toBe(10);
  expect(r.argvs.some((a) => FORBIDDEN.includes(a[0] ?? ""))).toBe(false);
});

test("init reports ok when a browser is found and prints no fix", async () => {
  const r = await run(0);
  expect(r.out.split("\n")).toContain("browser: ok");
  expect(r.out).not.toContain("install browser");
  expect(r.argvs.some((a) => FORBIDDEN.includes(a[0] ?? ""))).toBe(false);
});

test("init prints no browser line on macOS", async () => {
  const r = await run(1, "darwin");
  expect(r.out).not.toContain("browser");
});
