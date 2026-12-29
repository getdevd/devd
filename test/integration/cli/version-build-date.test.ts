import { expect, test } from "bun:test";
import { join } from "node:path";
import { VERSION } from "../../../src/core/version.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");

test("a built CLI prints the date it was built, not the date it runs", async () => {
  const home = tempDir("version-build-date-");
  const out = join(home, "devd.js");
  // SOURCE_DATE_EPOCH fixes the build date: 2001-02-03 UTC, long before today.
  const build = await exec({
    cmd: process.execPath,
    args: ["build", MAIN, "--target=bun", "--outfile", out],
    purpose: "test: bundle the CLI with a known build date",
    // hygiene-allow real-deadline: the bundle takes under a second; the deadline only cuts a hung child.
    timeoutMs: 25_000,
    env: childEnv(home, { SOURCE_DATE_EPOCH: "981173106" }),
  });
  expect(build.exitCode).toBe(0);
  // The run happens now, on another date, and with another SOURCE_DATE_EPOCH.
  const ran = await exec({
    cmd: process.execPath,
    args: [out, "--version"],
    purpose: "test: run the bundled CLI on a later date",
    // hygiene-allow real-deadline: the run ends in under a second; the deadline only cuts a hung child.
    timeoutMs: 15_000,
    env: childEnv(home, { SOURCE_DATE_EPOCH: "1893456000" }),
  });
  expect(ran.exitCode).toBe(0);
  expect(ran.stdout.split("\n")).toEqual([VERSION, "built: 2001-02-03", ""]);
}, 50_000);
