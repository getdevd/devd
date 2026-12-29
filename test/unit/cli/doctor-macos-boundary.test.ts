import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { MachineProbe } from "../../../src/sessions/machine.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function boundary(platform: "linux" | "darwin", config: object, srt: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  writeClaudePlugins(home);
  let out = "";
  const never = () => {
    throw new Error("not available");
  };
  const probe: MachineProbe = {
    ...fakeProbe(),
    platform,
    sandboxHost: async () =>
      srt ? { ok: true } : { ok: false, missing: [{ what: "srt", fix: "install srt" }] },
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never,
    reviewer: never,
    verifyResults: never,
    runner: never,
    codeHost: never,
    git: never,
    readStdin: async () => "",
    probe,
    version: TEST_VERSION,
    exec: async () => {
      throw new Error("doctor started a process");
    },
  };
  await doctorCommand(["--json"], deps);
  return JSON.parse(out).write_boundary;
}

test("a standalone macOS install reports the per-start sandbox", async () => {
  expect(await boundary("darwin", {}, true)).toBe("sandbox");
  expect(await boundary("darwin", {}, false)).toBe("sandbox-missing");
});

test("a macOS install with machines, and a Linux install, keep the path deny report", async () => {
  expect(await boundary("darwin", { machines: {} }, true)).toBe("path-deny-only");
  expect(await boundary("linux", {}, true)).toBe("path-deny-only");
});
