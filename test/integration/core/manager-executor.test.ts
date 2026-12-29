import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { executeManagerCommands } from "../../../src/core/manager-executor.ts";
import { pollUntil } from "../../helpers/race.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

function snapshot(path: string): string | null {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function output(result: { output: readonly { bytes: Uint8Array }[] }): string {
  return Buffer.concat(result.output.map((c) => c.bytes)).toString();
}

test("real manager commands preserve literal argv, status and process group cleanup", async () => {
  const manager = tempDir();
  const checkout = tempDir();
  const bun = realpathSync(process.execPath);
  expect(relative(checkout, bun).startsWith("../")).toBe(true);
  const paths = [
    join(homedir(), ".claude", "settings.json"),
    join(homedir(), ".claude", "settings.local.json"),
    join(homedir(), ".claude.json"),
    join(homedir(), ".devd", "config.json"),
  ];
  const before = paths.map(snapshot);
  const marker = join(checkout, "marker");
  const sentinel = join(checkout, "sentinel");
  const pidfile = join(checkout, "pids");
  const injection = `literal; touch ${sentinel} #`;
  const script = `await Bun.write(process.argv[1], "marker"); console.log(JSON.stringify(process.argv))`;
  const child = `await Bun.write(process.argv[1], String(process.pid)); await new Promise(() => {})`;
  const parent = `const p = Bun.spawn([process.execPath, "-e", ${JSON.stringify(child)}, process.argv[1]], {stdout:"ignore",stderr:"ignore"}); console.log(process.pid); await p.exited`;
  const commands = [
    { argv: [bun, "-e", script, marker, injection], timeout_ms: 1000 },
    { argv: [bun, "-e", 'console.error("expected failure"); process.exit(23)'], timeout_ms: 1000 },
    { argv: [bun, "-e", parent, pidfile], timeout_ms: 1000 },
  ];
  writeFileSync(
    join(manager, "config.json"),
    JSON.stringify({ projects: { p: { repo: "/r/x", verification_commands: commands } } }),
  );
  const result = await executeManagerCommands(manager, "p", checkout, {
    clock: new SupervisedClock(),
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw Error(result.error);
  const [first, second, timeout] = result.results;
  if (first === undefined || second === undefined || timeout === undefined)
    throw Error("missing result");
  expect(first.argv).toEqual([bun, "-e", script, marker, injection]);
  expect(first.exitCode).toBe(0);
  expect(readFileSync(marker, "utf8")).toBe("marker");
  expect(JSON.parse(output(first))).toEqual([bun, marker, injection]);
  expect(existsSync(sentinel)).toBe(false);
  expect(second?.exitCode).toBe(23);
  expect(output(second)).toContain("expected failure");
  expect(timeout?.timedOut).toBe(true);
  expect(timeout?.signal).toBe("SIGKILL");
  expect(existsSync(pidfile)).toBe(true);
  const pgid = Number(output(timeout).trim());
  expect(pgid).toBeGreaterThan(0);
  const grandchild = Number(readFileSync(pidfile, "utf8"));
  expect(grandchild).toBeGreaterThan(0);
  try {
    expect(await pollUntil(() => !alive(pgid) && !alive(grandchild), 1000)).toBe(true);
  } finally {
    for (const pid of [pgid, grandchild].filter(alive)) process.kill(pid, "SIGKILL");
  }
  expect(paths.map(snapshot)).toEqual(before);
  console.log(
    JSON.stringify({
      executable: bun,
      actualArgv: JSON.parse(output(first)),
      marker: readFileSync(marker, "utf8"),
      injectionSentinel: existsSync(sentinel),
      nonzeroExit: second.exitCode,
      nonzeroOutput: output(second),
      timeout: timeout.timedOut,
      timeoutSignal: timeout.signal,
      parentPid: pgid,
      grandchildPid: grandchild,
    }),
  );
}, 9000);
