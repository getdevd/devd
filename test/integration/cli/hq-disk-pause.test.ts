import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(import.meta.dir, "../../helpers/disk-pause-run.sh");

describe("devd tick on a disk under the critical line", () => {
  test("two real passes pause and change nothing; the third runs and backs up", async () => {
    const mount = tempDir("hq-disk-pause-");
    const run = await exec({
      cmd: "unshare",
      args: ["-rm", "bash", SCRIPT, mount],
      purpose: "test: real devd tick on a small tmpfs",
      // hygiene-allow real-deadline: three real ticks and a fill of a small mount; the deadline cuts a hung child.
      timeoutMs: 45_000,
      cwd: mount,
      env: childEnv(mount),
    });
    // The output of the real run is the evidence: the runner of this test saves it.
    console.log(`${run.stdout}\nstderr=${run.stderr}\nexit=${run.exitCode}`);
    const out = run.stdout;
    expect(run.exitCode).toBe(0);
    for (const i of [1, 2]) {
      expect(out).toContain(`pause_lines_pass_${i}=1 log_lines_added_pass_${i}=1`);
      expect(out).toContain(`untouched_pass_${i}=yes`);
    }
    expect(out).toContain("tick_run_added=1");
    expect(out).toContain("quick_check=ok");
    expect(out).toContain("backups=1");
    expect(out).toMatch(/integrity_check=ok file=devd-\d{8}T\d{6}Z\.db/);
  });
});
