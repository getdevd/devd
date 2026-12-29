import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { probeSessionPath } from "../../../src/sessions/claude/worker-probe.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { asUnitRuns } from "../../helpers/systemd.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The `sh -c` script doctor hands to systemd-run, read from the request it makes. */
async function probeScript(): Promise<string> {
  let script = "";
  const clock = new FakeClock();
  await probeSessionPath({
    clock,
    logger: new MemoryLogger(clock),
    env: { HOME: "/home/u", PATH: "/usr/bin" },
    nonce: () => "n",
    exec: async (req: RunRequest) => {
      script = asUnitRuns(req.args ?? []).at(-1) ?? "";
      return ran(0);
    },
  });
  return script;
}

/** Runs the script under a real sh whose PATH holds stubs for the given commands only. */
async function runScript(script: string, present: readonly string[]) {
  const bin = join(tempDir(), "bin");
  mkdirSync(bin);
  for (const name of present) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, name), 0o755);
  }
  // `command -v` is a shell builtin: it looks only in the stub directory.
  const res = await exec({
    cmd: tool("sh"),
    args: ["-c", script],
    purpose: "test: run the probe script",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 5000,
    env: childEnv(bin, { PATH: bin }),
  });
  return { code: res.exitCode, stdout: res.stdout };
}

describe("the doctor probe script", () => {
  const cases: [string, string[], number, string][] = [
    ["both absent", [], 1, "missing: devd\nmissing: claude\n"],
    ["devd absent", ["claude"], 1, "missing: devd\n"],
    ["claude absent", ["devd"], 1, "missing: claude\n"],
    ["both present", ["devd", "claude"], 0, ""],
  ];
  for (const [name, present, code, stdout] of cases) {
    test(`${name}: exit ${code}`, async () => {
      expect(await runScript(await probeScript(), present)).toEqual({ code, stdout });
    }, 15_000);
  }
});
