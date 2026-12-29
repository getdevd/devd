import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import cleanupScript from "../../../scripts/disk-cleanup.sh" with { type: "text" };
import type { CliDeps } from "../../../src/cli/deps.ts";
import { machineCommand } from "../../../src/cli/machine.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { cleanupCron } from "../../../src/machines/cleanup.ts";
import { tempDir } from "../../helpers/tmp.ts";

const never = (what: string) => () => {
  throw new Error(`no ${what}`);
};

function depsFor(
  home: string,
  env: Record<string, string>,
  out: (t: string) => void = () => {},
  err: (t: string) => void = () => {},
): CliDeps {
  return {
    clock: new FakeClock(1_000),
    env,
    cwd: home,
    out,
    err,
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
  };
}

/** A temp HOME and a fake `crontab` that keeps its table in a file, on a PATH of its own. */
function rig() {
  const home = tempDir();
  const bin = join(home, "fakebin");
  mkdirSync(bin);
  const table = join(home, "cron-table");
  writeFileSync(
    join(bin, "crontab"),
    `#!/bin/sh\nif [ "$1" = "-l" ]; then cat "${table}" 2>/dev/null; exit 0; fi\ncat >"${table}"\n`,
  );
  chmodSync(join(bin, "crontab"), 0o755);
  let out = "";
  const deps = depsFor(home, { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, (t) => {
    out += t;
  });
  return {
    home,
    run: () => machineCommand(["sync", "--local"], deps),
    out: () => out,
    table: () => readFileSync(table, "utf8"),
  };
}

describe("devd machine sync --local", () => {
  test("writes the embedded script and each cron entry once, also on a second run", async () => {
    const r = rig();
    expect(await r.run()).toBe(0);
    expect(r.out()).toContain("cleanup: installed");
    expect(readFileSync(join(r.home, ".devd/bin/disk-cleanup.sh"), "utf8")).toBe(cleanupScript);
    const wanted = cleanupCron(1, undefined, {}).split("\n");
    expect(r.table().trim().split("\n")).toEqual(wanted);
    expect(await r.run()).toBe(0);
    expect(r.table().trim().split("\n")).toEqual(wanted);
  });

  test("refuses a version with --local", async () => {
    const r = rig();
    const code = await machineCommand(
      ["sync", "--local", "1.2.3"],
      depsFor(r.home, { HOME: r.home }),
    );
    expect(code).toBe(2);
  });
});
