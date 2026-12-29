import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

async function doctor(switchText: string | null, args: string[] = []) {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "drill"), { recursive: true });
  writeClaudePlugins(home);
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  if (switchText !== null)
    writeFileSync(join(home, ".devd", "drill", "tick-off-until"), switchText);
  let out = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "devd" ? "/usr/bin/devd" : whichAll(c)),
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    probe: fakeProbe(),
    version: TEST_VERSION,
    transport: fakeTransport([]),
    exec: async () => ran(0, "{}"),
  };
  const code = await doctorCommand(args, deps);
  return { code, out };
}

const FUTURE = new Date(NOW + 600_000).toISOString();
const PAST = new Date(NOW - 1000).toISOString();

describe("devd doctor and the drill switch", () => {
  test("a future time is a warning in text and a field in json, and the exit stays 0", async () => {
    const text = await doctor(FUTURE);
    expect(text.out).toContain(`warn drill: tick off until ${FUTURE}\n`);
    expect(text.code).toBe(0);
    expect(JSON.parse((await doctor(FUTURE, ["--json"])).out).drill_tick_off_until).toBe(FUTURE);
  });

  test.each([
    ["a past time", PAST],
    ["garbage text", "not a time"],
    ["an empty file", ""],
    ["no file", null],
  ])("%s gives no warning", async (_name, text) => {
    expect((await doctor(text)).out).not.toContain("drill");
    expect(JSON.parse((await doctor(text, ["--json"])).out)).not.toHaveProperty(
      "drill_tick_off_until",
    );
  });
});
