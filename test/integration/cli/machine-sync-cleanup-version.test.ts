import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { machineCommand } from "../../../src/cli/machine.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ran, SequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const never = (what: string) => () => {
  throw new Error(`no ${what}`);
};

/** A release sync that runs in the process of version 1.0.0 and syncs version 2.0.0 on HQ. */
function rig(runningVersion: string) {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  writeFileSync(join(devd, "config.json"), "{}");
  mkdirSync(join(devd, "bin", "2.0.0"), { recursive: true });
  writeFileSync(join(devd, "bin", "2.0.0", "devd"), "");
  const calls: string[] = [];
  const transport = new SequencedTransport([ran(0, "2.0.0\n")]);
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_HOME: devd, PATH: "/usr/bin:/bin" },
    cwd: home,
    out: () => {},
    err: () => {},
    version: runningVersion,
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    transport,
    exec: async (req) => {
      calls.push([req.cmd, ...(req.args ?? [])].join(" "));
      return ran(0);
    },
  };
  const installs = () => transport.calls.filter((c) => c.opts.stdin !== undefined);
  return { devd, calls, installs, run: () => machineCommand(["sync", "2.0.0"], deps) };
}

test("a sync that runs in an older version hands the cleanup install to the new binary", async () => {
  const r = rig("1.0.0");
  expect(await r.run()).toBe(0);
  expect(r.calls).toEqual([
    `${join(r.devd, "bin", "2.0.0", "devd")} machine sync 2.0.0 --cleanup-only`,
  ]);
  expect(r.installs()).toEqual([]);
});

test("a sync that runs in the target version installs the cleanup itself", async () => {
  const r = rig("2.0.0");
  expect(await r.run()).toBe(0);
  expect(r.calls).toEqual([]);
  expect(r.installs().length).toBe(1);
});
