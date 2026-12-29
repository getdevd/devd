import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// One real shell of at most 20 s, plus 5 s of setup: the 25 s file budget.
const RUN_MS = 20_000;
const KEY = "kdeadbeef00000000";
const SECRET = "the-rerun-secret-value";

test("the loader the detach built, run for real, gives a probe the secret and the key and removes the file", async () => {
  const home = tempDir("rerun-key-loader-");
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, "proc"));
  const requests: RunRequest[] = [];
  const clock = new FakeClock(1_000);
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    procDir: join(home, "proc"),
    model: "m",
    env: {
      HOME: home,
      XDG_RUNTIME_DIR: "/run/user/1000",
      PATH: "/usr/bin:/bin",
      DEVD_HQ_KEY: KEY,
      DEVD_SESSION_SECRET: SECRET,
    },
    newId: () => "00000000-0000-4000-8000-0000000000aa",
    sandbox: { passed: false },
    exec: async (req) => {
      requests.push(req);
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 0,
      });
    },
  });
  expect(await runner.detach(["pmv", "--card", "MOX-5"])).toEqual(ok(undefined));
  const args = requests.find((r) => r.cmd === "systemd-run")?.args ?? [];
  // The unit's command is what follows `--`; systemd reads `$$` as one `$`.
  const unit = args.slice(args.indexOf("--") + 1).map((w) => w.replaceAll("$$", "$"));
  const path = unit[unit.indexOf("devd-secret") + 1] ?? "";
  expect(existsSync(path)).toBe(true);
  const loader = unit.slice(0, unit.indexOf("env"));
  const probe = ["sh", "-c", 'printf "%s|%s" "$DEVD_SESSION_SECRET" "$DEVD_HQ_KEY"', "probe"];
  const res = await exec({
    cmd: loader[0] ?? "sh",
    args: [...loader.slice(1), ...probe],
    // The unit env holds the key, as `--setenv` makes it; the secret comes from the file.
    env: childEnv(home, { DEVD_HQ_KEY: KEY }),
    purpose: "test: run the secret loader in front of a probe",
    timeoutMs: RUN_MS,
  });
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toBe(`${SECRET}|${KEY}`);
  expect(existsSync(path)).toBe(false);
});
