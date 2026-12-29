/** scripts/test-run.sh start order: a full run starts the slowest integration file first. */
import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Each gate call is cut off at 20 s. */
const RUN_MS = 20_000;

/** File -> p95 in ms; "new.test.ts" has no p95 in the table. */
const P95: Record<string, number> = { "a.test.ts": 100, "b.test.ts": 900, "c.test.ts": 500 };
const FILES = ["a.test.ts", "b.test.ts", "c.test.ts", "new.test.ts"];

/** Runs the real script on four stub files; returns the files in the order `bun test` started them. */
async function starts(args: readonly string[]): Promise<{ code: number | null; order: string[] }> {
  const dir = tempDir();
  const root = join(dir, "root");
  for (const sub of ["scripts", "lint", "test/integration", "test/unit"])
    mkdirSync(join(root, sub), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/test-run.sh"), join(root, "scripts/test-run.sh"));
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(
    join(root, "test/integration/manifest.json"),
    JSON.stringify(
      FILES.map((file) => ({ file, why: "a stub file for the order test", budget_s: 10 })),
    ),
  );
  // "new.test.ts" has a row (lint needs one) but no measurement yet, so it has no p95.
  const table = Object.fromEntries(
    FILES.map((file) => [
      file,
      { old: 10, ...(file in P95 ? { p95_ms: P95[file] } : {}), new: 10 },
    ]),
  );
  writeFileSync(join(root, "test/integration/budgets-4core.json"), JSON.stringify(table, null, 2));
  mkdirSync(join(root, "test/helpers"), { recursive: true });
  writeFileSync(
    join(root, "test/helpers/budget-floors.ts"),
    `export const HISTORICAL_8_CORE: Record<string, number> = ${JSON.stringify(Object.fromEntries(FILES.map((f) => [f, 10])))};\n`,
  );
  for (const f of FILES) writeFileSync(join(root, "test/integration", f), "");
  writeFileSync(join(root, "test/unit/u.test.ts"), "");
  const log = join(dir, "starts");
  const bun = join(dir, "stub-bun");
  writeFileSync(bun, `#!/bin/sh\nfor a; do last=$a; done\necho "$last" >> "${log}"\nexit 0\n`);
  chmodSync(bun, 0o755);
  const home = join(dir, "home");
  mkdirSync(home);
  const ran = await exec({
    cmd: "bash",
    args: [join(root, "scripts/test-run.sh"), ...args],
    purpose: "test: the test gate start order with a stub bun",
    timeoutMs: RUN_MS,
    cwd: root,
    env: childEnv(home, {
      TMPDIR: dir,
      DEVD_TEST_RUN_BUN: bun,
      DEVD_TEST_RUN_CORES: "4",
      DEVD_TEST_RUN_LOAD: "0.5",
      DEVD_TEST_RUN_ADMIT_WAIT: "0",
      DEVD_TEST_RUN_SNAP_CMD: "false",
      DEVD_TEST_RUN_LIMITS_CMD: "true",
      DEVD_TEST_RUN_BUILD_CMD: 'printf "#!/bin/sh\\n" > "$1"',
    }),
  });
  if (ran.exitCode !== 0) throw new Error(ran.stdout + ran.stderr);
  const order = readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("test/integration/"))
    .map((l) => l.replace("test/integration/", ""));
  return { code: ran.exitCode, order };
}

describe("scripts/test-run.sh start order", () => {
  test("full run starts the slowest first", async () => {
    const full = await starts([]);
    expect(full.code).toBe(0);
    expect(full.order).toEqual(["new.test.ts", "b.test.ts", "c.test.ts", "a.test.ts"]);
    const given = [
      "test/integration/a.test.ts",
      "test/integration/c.test.ts",
      "test/integration/b.test.ts",
    ];
    const selected = await starts(given);
    expect(selected.code).toBe(0);
    expect(selected.order).toEqual(["a.test.ts", "c.test.ts", "b.test.ts"]);
  }, 50_000);
});
