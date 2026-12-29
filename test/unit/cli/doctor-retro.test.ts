/** `devd doctor` names `models.retro` when the retro is on and no model is set for it. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function doctor(config: unknown): Promise<string> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  let out = "";
  const never = () => {
    throw new Error("not available");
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
    probe: fakeProbe(),
    version: TEST_VERSION,
    exec: async () => {
      throw new Error("doctor started a process");
    },
  };
  await doctorCommand([], deps);
  return out;
}

const base = { connections: {}, projects: {} };

test("names models.retro when retro is enabled and no model is set", async () => {
  expect(await doctor({ ...base, retro: { enabled: true } })).toContain(
    "FAIL retro: retro.enabled is true but models.retro",
  );
});

test("is silent with a model set, or with retro off", async () => {
  const set = await doctor({
    ...base,
    retro: { enabled: true },
    models: { retro: "claude-opus-5-5" },
  });
  const off = await doctor(base);
  expect(set).not.toContain("FAIL retro");
  expect(off).not.toContain("FAIL retro");
});
