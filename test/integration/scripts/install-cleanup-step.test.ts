import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/cli.ts";
import { install, machine, smallBinary } from "../../helpers/install-machine.ts";
import { tempDir } from "../../helpers/tmp.ts";

const VERSION = "9.9.9";

/** A fake devd that answers --version and logs every other call to `log`. */
function fakeDevd(log: string, exitCode = 0): string {
  const path = smallBinary(VERSION);
  writeFileSync(
    path,
    `#!/bin/sh\n[ "$1" = --version ] && { echo ${VERSION}; exit 0; }\necho "$*" >> "${log}"\necho "fake cleanup output"\nexit ${exitCode}\n`,
    { mode: 0o755 },
  );
  return path;
}

describe("scripts/install.sh cleanup step", () => {
  test("calls `devd machine sync --local` once, after the link", async () => {
    const log = join(tempDir(), "calls.log");
    const m = machine(VERSION, fakeDevd(log));
    const res = await install(m, VERSION, { DEVD_SKIP_PLUGIN: "1" });
    expect(res.code).toBe(0);
    expect(existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).toEqual([
      "machine sync --local",
    ]);
    expect(res.output).toContain("installed the disk cleanup");
    expect(res.output.indexOf("linked ")).toBeLessThan(
      res.output.indexOf("installed the disk cleanup"),
    );
  });

  test("a failed cleanup step is reported and the install still succeeds", async () => {
    const log = join(tempDir(), "calls.log");
    const m = machine(VERSION, fakeDevd(log, 3));
    const res = await install(m, VERSION, { DEVD_SKIP_PLUGIN: "1" });
    expect(res.code).toBe(0);
    expect(res.output).toContain("could not install the disk cleanup");
  });

  test("the script holds the call", () => {
    const text = readFileSync(join(REPO_ROOT, "scripts/install.sh"), "utf8");
    expect(text).toContain("machine sync --local");
  });
});
