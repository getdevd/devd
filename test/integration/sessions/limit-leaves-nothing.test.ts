/**
 * After the time limit no process of a container step is alive, also when `timeout` kills only
 * its direct child (uutils coreutils, Ubuntu 26.04). The stand-in `timeout` leads its own group,
 * as both real tools do, and the stand-in `docker` ignores TERM and has a child of its own.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { orphanContainers, stopStacksScript } from "../../../src/sessions/worktrees.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STEPS: Record<string, (limitS: number) => string> = { orphanContainers, stopStacksScript };

/** True while the process runs. A zombie waits only for its parent to reap it: it is ended. */
const alive = (pid: number) => {
  try {
    const state = /^State:\s*(\S)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
    return state !== "Z";
  } catch {
    return false;
  }
};

/** Yields to the event loop, in a bounded loop, until every pid to end; returns the ones still alive. */
async function stillAlive(pids: number[]): Promise<number[]> {
  let left = pids.filter(alive);
  for (let i = 0; i < 200_000 && left.length > 0; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    left = left.filter(alive);
  }
  return left;
}

for (const [name, step] of Object.entries(STEPS)) {
  test(`${name} leaves no process after the limit and exits 1`, async () => {
    const root = tempDir();
    const pids = join(root, "pids");
    writeFileSync(
      join(root, "timeout"),
      [
        "#!/bin/sh",
        // Lead a group of its own, like the real tool.
        '[ -n "$LEAD" ] || LEAD=1 exec setsid "$0" "$@"',
        "shift 3",
        '"$@" & c=$!',
        "sleep 0.3",
        "kill -KILL $c",
        "exit 124",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const hang = "sleep 30 &"; // hygiene-allow real-deadline: a stand-in docker that hangs until the step kills it.
    writeFileSync(
      join(root, "docker"),
      `#!/bin/sh\ntrap "" TERM\necho $$ >> ${pids}\n${hang}\necho $! >> ${pids}\nwait\n`,
      { mode: 0o755 },
    );
    const res = await exec({
      cmd: "/bin/sh",
      args: ["-c", step(1), "sh", join(root, "none")],
      purpose: "test: a container step leaves no process after its limit",
      // hygiene-allow real-deadline: a kill limit for a step that ends in under a second.
      timeoutMs: 5_000,
      env: childEnv(root, { PATH: `${root}:/usr/bin:/bin` }),
    });
    expect(res.exitCode).toBe(1);
    expect(existsSync(pids)).toBe(true);
    const found = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    expect(found.length).toBe(2);
    const left = await stillAlive(found);
    for (const p of left) process.kill(p, "SIGKILL");
    expect(left).toEqual([]);
  });
}
