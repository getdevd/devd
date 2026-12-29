/** scripts/test-run.sh binary cache: a gate run reuses the binary of the same inputs. */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

/** Each gate call is cut off at 20 s. */
const RUN_MS = 20_000;
/** The longest `git init` may take. */
const GIT_MS = 5_000;
/** The gate's default build entry; the fixture holds a stub of it that compiles nothing. */
const BUILD_ENTRY = join("scripts", "build-binary.sh");

/** A stub bun: --version prints the content of the version file next to it; anything else passes. */
const STUB_BUN = `#!/bin/sh
if [ "$1" = --version ]; then cat "$0.version"; exit 0; fi
exit 0
`;

/** The fixture's build entry: logs one line per call and writes a stub binary. */
const BUILD_SCRIPT = `#!/usr/bin/env bash
# build entry, version 1
[[ -z \${DEVD_BUILD_LOG:-} ]] || printf 'build-entry %s\\n' "$1" >>"$DEVD_BUILD_LOG"
printf '#!/bin/sh\\necho gate-binary\\n' >"$1" && chmod +x "$1"
`;

type Fixture = {
  root: string;
  log: string;
  write: (rel: string, text: string) => void;
  run: (env?: Record<string, string>) => Promise<{ code: number | null; out: string }>;
  builds: () => number;
  bun: string;
};

/** The cases run at once, so their dirs live under one dir kept for the whole file. */
let casesDir: string | undefined;
let caseCount = 0;
function caseDir(): string {
  casesDir ??= lastingTempDir("devd-binary-cache-", () => {
    casesDir = undefined;
  });
  const dir = join(casesDir, String(caseCount++));
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function fixture(): Promise<Fixture> {
  const dir = caseDir();
  const root = join(dir, "root");
  for (const sub of ["scripts", "lint", "test/integration", "test/unit", "src", "roles"])
    mkdirSync(join(root, sub), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/test-run.sh"), join(root, "scripts/test-run.sh"));
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  const write = (rel: string, text: string) => {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write(
    "test/integration/manifest.json",
    JSON.stringify([{ file: "a.test.ts", why: "stub", budget_s: 10 }]),
  );
  write("test/integration/a.test.ts", "");
  write(BUILD_ENTRY, BUILD_SCRIPT);
  write("src/main.ts", "export {};\n");
  write("roles/r.md", "role\n");
  for (const f of ["package.json", "bun.lock", "tsconfig.json", "bunfig.toml"]) write(f, `${f}\n`);
  const bun = join(dir, "stub-bun");
  writeFileSync(bun, STUB_BUN);
  writeFileSync(`${bun}.version`, "1.0.0\n");
  chmodSync(bun, 0o755);
  const home = join(dir, "home");
  mkdirSync(home);
  const log = join(dir, "build.log");
  await exec({
    cmd: "git",
    args: ["init", "-q", root],
    purpose: "test: a git dir for the cache",
    timeoutMs: GIT_MS,
  });
  return {
    root,
    log,
    bun,
    write,
    builds: () =>
      existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0,
    run: async (env = {}) => {
      const ran = await exec({
        cmd: "bash",
        args: [join(root, "scripts/test-run.sh"), "test/integration/a.test.ts"],
        purpose: "test: the test gate with a stub build",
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
          DEVD_BUILD_LOG: log,
          ...env,
        }),
      });
      return { code: ran.exitCode, out: ran.stdout + ran.stderr };
    },
  };
}

/** Runs twice with no change, then once after `change`: how many builds each made. */
async function builds(
  change: (f: Fixture) => Record<string, string> | undefined,
): Promise<number[]> {
  const f = await fixture();
  const counts: number[] = [];
  const r1 = await f.run();
  expect(r1.code).toBe(0);
  counts.push(f.builds());
  const r2 = await f.run();
  expect(r2.code).toBe(0);
  counts.push(f.builds());
  const env = change(f);
  const r3 = await f.run(env);
  expect(r3.code).toBe(0);
  counts.push(f.builds());
  return counts;
}

describe("scripts/test-run.sh binary cache", () => {
  test.concurrent("second run reuses the binary", async () => {
    const f = await fixture();
    expect((await f.run()).code).toBe(0);
    const second = await f.run();
    expect(second.code).toBe(0);
    expect(f.builds()).toBe(1);
    expect(second.out).toContain("devd binary: cached");
  }, 55_000);

  const CHANGES: [string, (f: Fixture) => Record<string, string> | undefined][] = [
    ["src", (f) => void f.write("src/main.ts", "export const x = 1;\n")],
    ["roles", (f) => void f.write("roles/r.md", "changed role\n")],
    ["bun.lock", (f) => void f.write("bun.lock", "changed\n")],
    ["tsconfig.json", (f) => void f.write("tsconfig.json", "changed\n")],
    ["bunfig.toml", (f) => void f.write("bunfig.toml", "changed\n")],
    ["build entry file", (f) => void f.write(BUILD_ENTRY, `${BUILD_SCRIPT}# v2\n`)],
    ["DEVD_TEST_RUN_BUILD_CMD", () => ({ DEVD_TEST_RUN_BUILD_CMD: `bash ${BUILD_ENTRY} "$1" #` })],
  ];
  for (const [name, change] of CHANGES) {
    test.concurrent(`a changed input rebuilds: ${name}`, async () => {
      expect(await builds(change)).toEqual([1, 1, 2]);
    }, 75_000);
  }

  const COMPILER: [string, (f: Fixture) => Record<string, string> | undefined][] = [
    ["package.json", (f) => void f.write("package.json", "changed\n")],
    [
      "another executable",
      (f) => {
        const other = `${f.bun}-copy`;
        cpSync(f.bun, other);
        cpSync(`${f.bun}.version`, `${other}.version`);
        return { DEVD_TEST_RUN_BUILD_BUN: other };
      },
    ],
    ["another version", (f) => void writeFileSync(`${f.bun}.version`, "2.0.0\n")],
  ];
  for (const [name, change] of COMPILER) {
    test.concurrent(`compiler and package changes rebuild: ${name}`, async () => {
      expect(await builds(change)).toEqual([1, 1, 2]);
    }, 75_000);
  }

  test.concurrent("off switch builds each run", async () => {
    const f = await fixture();
    const env = { DEVD_TEST_RUN_NO_BUILD_CACHE: "1" };
    expect((await f.run(env)).code).toBe(0);
    expect((await f.run(env)).code).toBe(0);
    expect(f.builds()).toBe(2);
  }, 55_000);
});
