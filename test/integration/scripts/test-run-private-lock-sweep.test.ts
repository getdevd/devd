/** A gate run under a private lock sweeps only a private shm base, never the shared /dev/shm. */
import { expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runSync } from "../../../src/core/run.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Each gate call is cut off at 10 s; two calls fit the 30 s file budget with room for cleanup. */
const RUN_MS = 10_000;

/** A disposable tree with the real script, a stub bun and one empty unit test. */
function disposableTree(): { root: string; bun: string } {
  const root = join(tempDir(), "root");
  for (const sub of ["scripts", "lint", "test/integration", "test/unit"])
    mkdirSync(join(root, sub), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/test-run.sh"), join(root, "scripts/test-run.sh"));
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "test/integration/manifest.json"), "[]");
  writeFileSync(join(root, "test/unit/a.test.ts"), "");
  const bun = join(root, "stub-bun");
  writeFileSync(bun, "#!/bin/sh\nexit 0\n");
  chmodSync(bun, 0o755);
  return { root, bun };
}

function gate(extra: Record<string, string>): string {
  const { root, bun } = disposableTree();
  const home = tempDir();
  const env = childEnv(home, {
    DEVD_GATE_LOCK: join(home, "gate.lock"),
    DEVD_TEST_RUN_BUN: bun,
    DEVD_TEST_RUN_LOCK_WAIT: "5",
    DEVD_TEST_RUN_SNAP_CMD: "true",
    DEVD_TEST_RUN_LOAD: "0",
    DEVD_TEST_RUN_LIMITS_CMD: "true",
    ...extra,
  });
  delete env.TMPDIR;
  delete env.DEVD_TEST_RUN;
  if (!extra.DEVD_TEST_RUN_SHM) delete env.DEVD_TEST_RUN_SHM;
  return runSync([tool("bash"), join(root, "scripts/test-run.sh"), "test/unit/a.test.ts"], {
    env,
    cwd: root,
    // hygiene-allow real-deadline: a kill limit for a gate run that ends by itself; it never fires.
    timeoutMs: RUN_MS,
  }).stdout;
}

test("a private lock keeps the real /dev/shm and sweeps a private base", () => {
  const shared = `/dev/shm/devd-test-privlock-${crypto.randomUUID()}`;
  mkdirSync(shared);
  try {
    const first = gate({});
    expect(existsSync(shared)).toBe(true);
    expect(first).not.toContain("shm-sweep:");

    const base = tempDir();
    const dead = join(base, "devd-test-dead");
    mkdirSync(dead);
    const second = gate({ DEVD_TEST_RUN_SHM: base });
    expect(existsSync(dead)).toBe(false);
    expect(second).toContain(`shm-sweep: removed ${dead} (left by a dead run, `);
  } finally {
    rmSync(shared, { recursive: true, force: true });
  }
}, 30_000);
