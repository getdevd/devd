import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { pollUntil } from "../../helpers/race.ts";
import { world } from "../../helpers/stop-hook-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Three waits of REAL_WAIT_MS and the 2 s reap: the budget_s of the manifest is above 17 s.
setDefaultTimeout(30_000);

/** The longest a real child of a test may run. */
const CHILD_MS = 10_000;
/** Real time to wait for the child to start, and again for it to die. */
const REAL_WAIT_MS = 5_000;

describe("a child of the hook", () => {
  test("is killed with its descendant at the limit", async () => {
    const dir = tempDir();
    const w = world("engineer");
    const pids = join(dir, "pids");
    const script = `tail -f /dev/null & echo "$$ $!" > ${pids}; wait`;
    let started = false;
    w.hold((op) => {
      if (op !== "idle") return null;
      started = true;
      return exec({
        cmd: "sh",
        args: ["-c", script],
        purpose: "test: child of the hook",
        timeoutMs: CHILD_MS,
      }).then((value) => ({ ok: true, value }));
    });
    const done = w.start();
    const seen: { code: number | null } = { code: null };
    void done.then((c) => {
      seen.code = c;
    });
    const group: { pid: number | null } = { pid: null };
    try {
      await pollUntil(
        () => started && existsSync(pids) && readFileSync(pids, "utf8").includes("\n"),
        REAL_WAIT_MS,
      );
      const [shell, sleeper] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
      group.pid = shell ?? null;
      const alive = (pid: number | undefined) => {
        try {
          process.kill(pid ?? 0, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(alive(shell) && alive(sleeper)).toBe(true);
      w.clock.advance(60_000);
      expect(await pollUntil(() => seen.code !== null, REAL_WAIT_MS)).toBe(true);
      expect(seen.code).toBe(0);
      expect(await pollUntil(() => !alive(shell) && !alive(sleeper), REAL_WAIT_MS)).toBe(true);
      expect(w.errs).toEqual(["devd stop hook: stateOnHq did not return in 60 s\n"]);
    } finally {
      // The test owns the child: kill the whole group and let the hook end, pass or fail.
      if (group.pid !== null) {
        try {
          process.kill(-group.pid, "SIGKILL");
        } catch {
          // The group is already gone.
        }
      }
      w.clock.advance(60_000);
      await pollUntil(() => seen.code !== null, REAL_WAIT_MS);
    }
  });
});
