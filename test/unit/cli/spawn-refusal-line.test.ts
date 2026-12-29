/** The first line of a preflight refusal names the failing checks; a newer devd on PATH is a wait. */
import { expect, test } from "bun:test";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { refuseOnPreflight } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { MachineProbe } from "../../../src/sessions/machine.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { fakeProbe, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);
const PREFIX = "devd spawn: refused, nothing was created:";

async function refusal(over: Partial<MachineProbe>, repo: string | null = null) {
  const home = tempDir();
  const deps: CliDeps = {
    ...depsFor(
      { home, clock },
      () => {},
      () => {},
    ),
    env: { PATH: "/fake/bin", DEVD_HOME: home, HOME: home },
    which: whichAll,
    probe: fakeProbe(over),
    version: "0.9.1046",
  };
  const text = await refuseOnPreflight(repo, "operator", new MemoryLogger(clock), deps);
  return text?.split("\n") ?? [];
}

const devd = (output: string, exitCode = 0): Partial<MachineProbe> => ({
  devdVersion: async () => ({ exitCode, output }),
});

test("a failed disk check names disk in the first line", async () => {
  const repo = tempDir();
  writeRepoConfig(repo);
  const lines = await refusal({ freeDiskBytes: () => 1, ...devd("0.9.1046") }, repo);
  expect(lines[0]?.startsWith(`${PREFIX} `)).toBe(true);
  expect(lines[0]).toContain("disk");
});

test("only devd-binary with a higher version on PATH gives the updated line", async () => {
  const lines = await refusal(devd("0.9.1047"));
  expect(lines[0]?.startsWith(`${PREFIX} devd was updated:`)).toBe(true);
  expect(lines[0]).toContain("0.9.1047");
  expect(lines[0]).toContain("0.9.1046");
  expect(lines[1]).toContain("devd-binary");
});

test("a lower or unreadable version is an ordinary refusal that names devd-binary", async () => {
  for (const probe of [devd("0.9.1045"), devd("garbage"), devd("boom", 1)]) {
    const lines = await refusal(probe);
    expect(lines[0]?.startsWith(`${PREFIX} devd was updated:`)).toBe(false);
    expect(lines[0]).toBe(`${PREFIX} devd-binary`);
  }
});

test("a second failing check makes the refusal ordinary", async () => {
  const lines = await refusal({
    ...devd("0.9.1047"),
    toolVersion: async () => ({ exitCode: 1, output: "" }),
  });
  expect(lines[0]?.startsWith(`${PREFIX} devd was updated:`)).toBe(false);
  expect(lines[0]).toContain("devd-binary");
  expect(lines[0]?.split(",").length).toBeGreaterThan(1);
});
