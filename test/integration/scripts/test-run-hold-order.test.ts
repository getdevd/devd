/**
 * scripts/test-run.sh when the hold cap falls just before a run publishes its group: the
 * watchdog reads no group, kills the script, and the run that starts later must not run.
 * A stand-in `perl` forces the order. The helpers are in test/helpers/test-run-fixture.ts.
 */
import { expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withPath } from "../../helpers/env.ts";
import {
  caseDir,
  GATE_MS,
  gate,
  holdClock,
  linuxOnly,
  lockFile,
} from "../../helpers/test-run-fixture.ts";

linuxOnly(
  "a run that starts after the hold cap fell does not run its command",
  async () => {
    const dir = caseDir();
    const hold = holdClock();
    const ran = join(dir, "ran");
    // The ceiling's timer ends when the gate does, so it holds no pipe after the gate is killed.
    const ceiling = join(dir, "ceiling");
    writeFileSync(ceiling, '#!/bin/sh\ntail --pid="$1" -f /dev/null\n');
    chmodSync(ceiling, 0o755);
    // The stand-in is a bash script: sh drops the exported watchdog functions.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const standIn = join(bin, "perl");
    writeFileSync(
      standIn,
      `#!/bin/bash
case "$*" in
  *'die "setsid'*)
    # The caller is the subshell of supervise_start; its parent is the gate script.
    script=$(ps -o ppid= -p "$PPID" | tr -d ' ')
    ${hold.setCmd(5)}
    tail --pid="$script" -f /dev/null
    ;;
esac
PATH=\${PATH#${bin}:}
exec perl "$@"
`,
    );
    chmodSync(standIn, 0o755);
    // The test file marks its run, then waits on this test process, so none stays after it.
    const file = `echo ran > "${ran}"\ntail --pid=${process.pid} -f /dev/null\n`;
    const r = await gate({
      timeoutMs: 2 * GATE_MS,
      files: { "test/unit/a.test.ts": file },
      env: {
        DEVD_GATE_LOCK: lockFile(),
        DEVD_TEST_RUN_LOCK_HOLD: "5",
        DEVD_TEST_RUN_WATCHDOG_CMD: ceiling,
        PATH: withPath(bin),
        ...hold.env,
      },
    });
    expect(existsSync(ran)).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(r.code).not.toBe(0);
  },
  2 * GATE_MS + 15_000,
);
