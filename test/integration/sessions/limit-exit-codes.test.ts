/**
 * The two container steps read the exit code of `timeout`: 137 (GNU coreutils) and 124 (uutils
 * coreutils, Ubuntu 26.04) both mean the limit killed the step. A fake `timeout` gives each code.
 */

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { orphanContainers, stopStacksScript } from "../../../src/sessions/worktrees.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STEPS: Record<string, (limitS: number) => string> = { orphanContainers, stopStacksScript };

for (const [name, step] of Object.entries(STEPS)) {
  const cases: { code: number; want: number }[] = [
    { code: 124, want: 1 },
    { code: 137, want: 1 },
    { code: 1, want: 0 },
    { code: 0, want: 0 },
  ];
  for (const { code, want } of cases) {
    test(`${name} exits ${want} when timeout exits ${code}`, async () => {
      const root = tempDir();
      writeFileSync(join(root, "timeout"), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
      const res = await exec({
        cmd: "/bin/sh",
        args: ["-c", step(1), "sh", join(root, "none")],
        purpose: "test: the exit code of a container step for a fake timeout",
        // hygiene-allow real-deadline: a kill limit for a command that ends at once.
        timeoutMs: 400,
        env: childEnv(root, { PATH: root }),
      });
      expect(res.exitCode).toBe(want);
    });
  }
}
