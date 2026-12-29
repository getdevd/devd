/**
 * scripts/test-run.sh with no file runs every test, so a change to a test file is checked by each
 * test that reads that file from disk. A scratch repo holds test A, which reads the text of test
 * file B and fails when B changed, and one unit and one integration test that nothing imports.
 * A branch changes only B. Each test writes its own mark when it runs.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

// hygiene-allow real-deadline: a bound on one real gate run in a scratch repo.
const CASE_MS = 200_000;
const MARKS = ["a", "b", "i", "u"];

const mark = (name: string): string =>
  `import { appendFileSync } from "node:fs";\nimport { join } from "node:path";\nappendFileSync(join(process.env.MARKS_DIR ?? "", "${name}"), "x");\n`;
const plain = (name: string): string =>
  `import { test } from "bun:test";\n${mark(name)}test("${name}", () => {});\n`;
const testB = (changed: boolean): string =>
  `${plain("b")}${changed ? "// changed on the branch\n" : ""}`;
const testA = (expected: string): string =>
  `import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
${mark("a")}test("a", () => {
  const b = readFileSync(join(import.meta.dir, "../integration/b.test.ts"), "utf8");
  expect(b).toBe(${JSON.stringify(expected)});
});
`;

async function git(root: string, home: string, ...args: string[]): Promise<void> {
  const r = await exec({
    cmd: "git",
    args: ["-C", root, ...args],
    env: childEnv(home, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    }),
    // hygiene-allow real-deadline: a bound on one git call in a scratch repo.
    timeoutMs: 10_000,
    purpose: "test: a scratch repo for the gate",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
}

/** The scratch repo on a branch that changes only B (and the expectation of A, when `accept`). */
async function scratch(accept: boolean): Promise<{ root: string; home: string; marks: string }> {
  const dir = tempDir("devd-every-test-");
  const root = join(dir, "repo");
  const home = join(dir, "home");
  const marks = join(dir, "marks");
  for (const d of [root, home, marks]) mkdirSync(d, { recursive: true });
  const files: Record<string, string> = {
    "test/unit/a.test.ts": testA(testB(false)),
    "test/unit/u.test.ts": plain("u"),
    "test/integration/b.test.ts": testB(false),
    "test/integration/i.test.ts": plain("i"),
    "test/integration/manifest.json": JSON.stringify(
      ["b", "i"].map((n) => ({
        file: `${n}.test.ts`,
        why: "a scratch integration test",
        budget_s: 10,
      })),
    ),
    ".gitignore": "node_modules\nsrc\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  // A checkout that still has the old selection entry copies it too, so a run on it shows the fault.
  for (const rel of [
    "scripts/test-run.sh",
    "scripts/test-gate.sh",
    "scripts/test-gate.ts",
    "lint/test-tiers.ts",
    "test/unit/guard.ts",
  ]) {
    if (!existsSync(join(REPO_ROOT, rel))) continue;
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(root, rel));
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  symlinkSync(join(REPO_ROOT, "src"), join(root, "src"));
  await git(root, home, "init", "-q", "-b", "main");
  await git(root, home, "add", ".");
  await git(root, home, "commit", "-q", "-m", "base");
  await git(root, home, "checkout", "-q", "-b", "card");
  writeFileSync(join(root, "test/integration/b.test.ts"), testB(true));
  if (accept) writeFileSync(join(root, "test/unit/a.test.ts"), testA(testB(true)));
  await git(root, home, "commit", "-q", "-a", "-m", "change B");
  return { root, home, marks };
}

async function gate(accept: boolean, args: string[]) {
  const s = await scratch(accept);
  const stub = join(s.home, "build-stub");
  writeFileSync(stub, '#!/bin/sh\n: > "$1"\n');
  chmodSync(stub, 0o755);
  const r = await exec({
    cmd: "bash",
    args: ["scripts/test-run.sh", ...args],
    cwd: s.root,
    env: childEnv(s.home, {
      TMPDIR: s.home,
      MARKS_DIR: s.marks,
      DEVD_GATE_LOCK: join(s.home, "gate.lock"),
      DEVD_TEST_RUN_BUN: process.execPath,
      DEVD_TEST_RUN_BUILD_BUN: process.execPath,
      DEVD_TEST_RUN_BUILD_CMD: `${stub} "$1"`,
      DEVD_TEST_RUN_LIMITS_CMD: "true",
      DEVD_TEST_RUN_ADMIT_WAIT: "0",
      DEVD_TEST_RUN_LOAD: "0.5",
      DEVD_TEST_RUN_SNAP_CMD: "false",
      DEVD_TEST_RUN_MEMORY_GIB: "64",
    }),
    // hygiene-allow real-deadline: a bound on the real gate run in a scratch repo.
    timeoutMs: 100_000,
    purpose: "test: the test gate with no file on a scratch repo",
  });
  return {
    code: r.exitCode,
    out: `${r.stdout}\n${r.stderr}`,
    marks: readdirSync(s.marks)
      .sort()
      .map((m) => (readFileSync(join(s.marks, m), "utf8") === "x" ? m : `${m}:twice`)),
  };
}

describe("scripts/test-run.sh with no file", () => {
  for (const args of [[], ["--all"]]) {
    const how = args.length === 0 ? "no option" : "--all";

    test(
      `${how}: a test that reads a changed test file fails, and every unit test still runs`,
      async () => {
        const r = await gate(false, args);
        // The unit tier failed, so the integration tier does not run.
        expect(r.marks).toEqual(["a", "u"]);
        expect(r.out).toContain("test/unit/a.test.ts");
        expect(r.code).toBe(1);
      },
      CASE_MS,
    );

    test(
      `${how}: when that test accepts the new file, every test runs and the gate passes`,
      async () => {
        const r = await gate(true, args);
        expect(r.marks).toEqual(MARKS);
        expect(r.code).toBe(0);
      },
      CASE_MS,
    );
  }
});
