import { expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The lines of the Timer section of a unit file. */
function timerSection(text: string): string[] {
  const after = text.split("[Timer]\n")[1] ?? "";
  return after.split("\n\n")[0]?.split("\n") ?? [];
}

test("both timer files hold AccuracySec=1s in their Timer section", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const code = await main(["poll", "--install"], {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/opt/bin:/usr/bin" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => "/opt/bin/devd",
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    probe: fakeProbe({ platform: "linux" }),
    exec: async () =>
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
  });
  expect(code).toBe(0);
  for (const name of ["devd-poll.timer", "devd-tick-check.timer"]) {
    const text = readFileSync(join(home, ".config", "systemd", "user", name), "utf8");
    expect(timerSection(text)).toContain("AccuracySec=1s");
  }
});
