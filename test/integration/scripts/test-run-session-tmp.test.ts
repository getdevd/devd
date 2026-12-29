/** The gate runner treats the temp folder devd made for a session as unset. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSync } from "../../../src/core/run.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = join(import.meta.dir, "../../..");
const PROBE = join(ROOT, "test/unit/zz-session-tmp-probe.test.ts");

/** Runs the gate script on a unit file that writes its TMPDIR to `out`; returns that value. */
function tmpdirSeenByTest(
  set: Record<string, string>,
  unset: readonly string[],
  scratch: string,
  out: string,
): string {
  writeFileSync(
    PROBE,
    `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("probe", () => { writeFileSync(${JSON.stringify(out)}, process.env.TMPDIR ?? ""); });\n`,
  );
  try {
    const env = childEnv(scratch, {
      DEVD_TEST_RUN_SNAP_CMD: "true",
      DEVD_TEST_RUN_LOAD: "0",
      DEVD_GATE_LOCK: join(scratch, "gate.lock"),
      DEVD_TEST_RUN_LOCK_WAIT: "5",
      ...set,
    });
    for (const k of ["DEVD_TEST_RUN", ...unset]) delete env[k];
    runSync([tool("bash"), "scripts/test-run.sh", "test/unit/zz-session-tmp-probe.test.ts"], {
      env,
      cwd: ROOT,
      // hygiene-allow real-deadline: a kill limit for a gate run that ends by itself; it never fires.
      timeoutMs: 12_000,
    });
  } finally {
    unlinkSync(PROBE);
  }
  return existsSync(out) ? readFileSync(out, "utf8") : "";
}

test("a session TMPDIR counts as unset, any other TMPDIR is kept", () => {
  const home = tempDir();
  const shm = tempDir();
  const other = tempDir();
  const devdHome = join(home, "devd-home");
  const session = join(devdHome, "tmp", "session", "card-1");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "keep.txt"), "kept\n");
  const lookalike = join(devdHome, "tmp", "session-other", "x");
  mkdirSync(lookalike, { recursive: true });
  const inShm = (v: string) => v.startsWith(`${shm}/`);

  const a = tmpdirSeenByTest(
    { DEVD_HOME: devdHome, TMPDIR: session, DEVD_TEST_RUN_SHM: shm },
    [],
    home,
    join(other, "out-a"),
  );
  expect(inShm(a)).toBe(true);
  expect(readFileSync(join(session, "keep.txt"), "utf8")).toBe("kept\n");

  const b = tmpdirSeenByTest(
    { DEVD_HOME: devdHome, TMPDIR: other, DEVD_TEST_RUN_SHM: shm },
    [],
    home,
    join(other, "out-b"),
  );
  expect(inShm(b)).toBe(false);
  expect(b.startsWith(other)).toBe(true);

  const c = tmpdirSeenByTest(
    { DEVD_HOME: devdHome, TMPDIR: lookalike, DEVD_TEST_RUN_SHM: shm },
    [],
    home,
    join(other, "out-c"),
  );
  expect(inShm(c)).toBe(false);
  expect(c.startsWith(lookalike)).toBe(true);

  // DEVD_HOME unset: the devd home is HOME/.devd.
  const homeSession = join(home, ".devd", "tmp", "session", "card-2");
  mkdirSync(homeSession, { recursive: true });
  const d = tmpdirSeenByTest(
    { HOME: home, TMPDIR: homeSession, DEVD_TEST_RUN_SHM: shm },
    ["DEVD_HOME"],
    home,
    join(other, "out-d"),
  );
  expect(inShm(d)).toBe(true);
  expect(existsSync(homeSession)).toBe(true);
}, 60_000);
