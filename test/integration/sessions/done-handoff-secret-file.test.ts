import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { asUnitRuns } from "../../helpers/systemd.ts";
import { tempDir } from "../../helpers/tmp.ts";

// One real child per test, with this deadline; it ends at once, so the deadline never fires.
const CHILD_MS = 5_000;
const VARIABLE = "DEVD_SESSION_SECRET";
const SECRET = "a1".repeat(32);
const SID = "00000000-0000-4000-8000-000000000001";
const HQ_SIDE = join(import.meta.dir, "done-handoff-secret-hq.worker.ts");

/**
 * The unit's command of a detach, run as a real child with `devd` replaced by `replacement`
 * and with the env the unit would store (what the detach passed with --setenv).
 */
async function detachAndProbe(
  afterDetach: (file: string) => void,
  replacement: readonly string[] = ["printenv", VARIABLE],
  childVars: Record<string, string> = {},
) {
  const dir = tempDir();
  const calls: RunRequest[] = [];
  const clock = new FakeClock(1);
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    env: { HOME: dir, PATH: "/usr/bin", DEVD_SESSION_ID: SID, [VARIABLE]: SECRET },
    model: "m",
    lockDir: join(dir, "locks"),
    exec: async (req) => {
      calls.push(req);
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    },
  });
  await runner.detach(["done-handoff", "h"]);
  const args = calls.find((c) => c.cmd === "systemd-run")?.args ?? [];
  const file = args[args.indexOf("devd-secret") + 1] ?? "";
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  afterDetach(file);
  const command = asUnitRuns(args.slice(args.indexOf("--") + 1));
  const [cmd = "", ...rest] = [...command.slice(0, command.indexOf("devd")), ...replacement];
  const unitEnv: Record<string, string> = {};
  const launch = calls.find((c) => c.cmd === "systemd-run");
  args.forEach((a, i) => {
    const name = args[i + 1] ?? "";
    if (a === "--setenv" && name.startsWith("DEVD_")) unitEnv[name] = launch?.env?.[name] ?? "";
  });
  const out = await exec({
    cmd,
    args: rest,
    env: childEnv(dir, { ...unitEnv, ...childVars }),
    purpose: "test: the unit command of a detach",
    timeoutMs: CHILD_MS,
  });
  return { out, file, before };
}

describe("the unit command of a detached done-handoff", () => {
  test("reads the secret from its file into its own env and removes the file", async () => {
    const r = await detachAndProbe(() => {});
    expect(r.before).toBe(SECRET);
    expect(r.out.stdout.trim()).toBe(SECRET);
    expect(existsSync(r.file)).toBe(false);
  });

  test("exits nonzero and prints no secret when the file is gone", async () => {
    const r = await detachAndProbe((file) => rmSync(file, { force: true }));
    expect(r.out.exitCode).not.toBe(0);
    expect(r.out.stdout + r.out.stderr).not.toContain(SECRET);
  });

  test("sends the secret to an enforcing HQ as the session, which accepts it", async () => {
    const r = await detachAndProbe(() => {}, [process.execPath, HQ_SIDE], {
      DEVD_TEST_HASH: hashSessionSecret(SECRET),
    });
    expect(r.out.stderr).toBe("");
    expect(r.out.stdout.trim()).toBe("accepted");
    expect(r.out.stdout + r.out.stderr).not.toContain(SECRET);
  });

  test("sends nothing the HQ accepts when the secret file is gone", async () => {
    const r = await detachAndProbe(
      (file) => rmSync(file, { force: true }),
      [process.execPath, HQ_SIDE],
      {
        DEVD_TEST_HASH: hashSessionSecret(SECRET),
      },
    );
    expect(r.out.exitCode).not.toBe(0);
    expect(r.out.stdout).not.toContain("accepted");
    expect(r.out.stdout + r.out.stderr).not.toContain(SECRET);
  });
});
