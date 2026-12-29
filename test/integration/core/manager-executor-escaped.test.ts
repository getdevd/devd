import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executeManagerCommands } from "../../../src/core/manager-executor.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { pollUntil, withDeadline } from "../../helpers/race.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * One `ps` field of a process, or null when it has ended. ps, not /proc: macOS has no /proc.
 */
async function psField(pid: number, field: "pgid" | "args"): Promise<string | null> {
  const r = await exec({
    cmd: "ps",
    args: ["-o", `${field}=`, "-p", String(pid)],
    purpose: "test: read the escaped process",
    // hygiene-allow real-deadline: a real ps child needs a real kill deadline; it returns in milliseconds.
    timeoutMs: 2_000,
    env: childEnv(tempDir()),
  });
  return r.exitCode === 0 ? r.stdout.trim() : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("timeout returns while an escaped descendant still holds stdout", async () => {
  const manager = tempDir();
  const checkout = tempDir();
  const bun = realpathSync(process.execPath);
  const pidfile = join(checkout, "escaped-pid");
  const script = `await Bun.write(process.argv[1], String(process.pid)); await Bun.sleep(8000)`;
  const parent = `const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(script)}, process.argv[1]], {detached:true, stdout:"inherit", stderr:"inherit"}); await child.exited`;
  writeFileSync(
    join(manager, "config.json"),
    JSON.stringify({
      projects: {
        p: {
          repo: "x",
          verification_commands: [{ argv: [bun, "-e", parent, pidfile], timeout_ms: 600 }],
        },
      },
    }),
  );
  const pending = executeManagerCommands(manager, "p", checkout, { clock: new SupervisedClock() });
  try {
    const result = await withDeadline("escaped pipe drain", pending, 3500).catch(() => null);
    expect(result).not.toBeNull();
    if (result === null || !result.ok) throw Error("executor did not return a result");
    expect(result.results[0]?.timedOut).toBe(true);
    expect(result.results[0]?.success).toBe(false);
    expect(result.results[0]?.truncated).toBe(false);
    expect(result.results[0]?.drainAbandoned).toBe(true);
    expect(existsSync(pidfile)).toBe(true);
    const pid = Number(readFileSync(pidfile, "utf8"));
    // It leads a process group of its own: it escaped the command's group.
    expect(await psField(pid, "pgid")).toBe(String(pid));
    expect(alive(pid)).toBe(true);
  } finally {
    let gone = true;
    if (existsSync(pidfile)) {
      const pid = Number(readFileSync(pidfile, "utf8"));
      // Only a process whose command names this test's pid file is signalled.
      const owned =
        Number.isSafeInteger(pid) &&
        pid > 1 &&
        ((await psField(pid, "args")) ?? "").includes(pidfile);
      if (owned) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already exited */
        }
        gone = await pollUntil(() => !alive(pid), 500);
      }
    }
    await withDeadline("fixture cleanup", pending, 2000).catch(() => {});
    expect(gone).toBe(true);
  }
}, 8000);
