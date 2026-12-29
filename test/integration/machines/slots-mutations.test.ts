import { describe, expect, test } from "bun:test";
import { cpSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

/**
 * Each mutation breaks one rule of the slot ledger in a scratch copy of the repository
 * and runs the test that guards the rule. The test must fail, by a failed assertion
 * (not a load or syntax error), and name the guarding test. The real files are not touched.
 */

const SPAWN = "src/sessions/spawn.ts";
const HOLD_TESTS = "test/unit/sessions/hold-slot.test.ts";

/** The longest one scratch run may take. One test file, one process. */
const RUN_MS = 10_000;

type Mutation = {
  readonly rule: string;
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  readonly tests: string;
  /** The test that must fail. */
  readonly fails: string;
};

const MUTATIONS: readonly Mutation[] = [
  {
    rule: "let a start succeed although its slot cannot be held",
    file: SPAWN,
    find: 'failure = { kind: "session", error: { kind: "start-failed", detail: held.detail } };',
    replace: "failure = null;",
    tests: HOLD_TESTS,
    fails:
      "a start whose stop fails every attempt fails with the start code and detail and leaves no slot",
  },
  {
    rule: "keep the starter's pid in the slot when the session cannot be stopped",
    file: SPAWN,
    find: "  slot.release();\n  const stop = await stopWithRetries",
    replace: "  const stop = await stopWithRetries",
    tests: HOLD_TESTS,
    fails:
      "a stop that fails every attempt still removes the slot, so the starter's pid is in none",
  },
];

/** A copy of the repository without .git, .devd and node_modules (linked back in). */
function scratchCopy(): string {
  const copy = lastingTempDir("devd-mutate-", () => {});
  cpSync(REPO_ROOT, copy, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(REPO_ROOT.length + 1);
      return rel !== ".git" && rel !== ".devd" && rel !== "node_modules";
    },
  });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(copy, "node_modules"));
  return copy;
}

async function runTests(copy: string, file: string) {
  const unit = file.startsWith("test/unit/");
  const args = [
    "test",
    ...(unit ? ["--preload", "./test/unit/guard.ts"] : []),
    "--timeout",
    "15000",
    file,
  ];
  return exec({
    cmd: process.execPath,
    args,
    cwd: copy,
    env: childEnv(copy),
    purpose: "test: run a guarded test on a mutated scratch copy",
    timeoutMs: RUN_MS,
  });
}

describe("slot ledger mutations", () => {
  const copy = scratchCopy();

  for (const m of MUTATIONS) {
    test(`${m.rule}: "${m.fails}" fails`, async () => {
      const path = join(copy, m.file);
      const original = readFileSync(path, "utf8");
      expect(original).toContain(m.find);
      writeFileSync(path, original.replace(m.find, m.replace));
      try {
        const res = await runTests(copy, m.tests);
        expect(res.exitCode).not.toBe(0);
        // The named test failed, by a failed assertion rather than a load error.
        expect(res.stderr).toContain(`(fail) `);
        expect(res.stderr).toMatch(new RegExp(`\\(fail\\) .*${regexSafe(m.fails)}`));
        expect(res.stderr).toContain("error: expect(");
        expect(res.stderr).not.toContain("SyntaxError");
      } finally {
        writeFileSync(path, original);
      }
    });
  }
});

function regexSafe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
