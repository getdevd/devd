/**
 * The test-hygiene check, through the lint gate: a small root holds a copy of
 * scripts/lint.sh and lint/test-hygiene.ts and one fixture test file, and
 * `LINT_CHECKS=test-hygiene bash scripts/lint.sh` must fail on each rule's fixture,
 * naming the file, the line and the rule, and pass on the forms each rule allows.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const GATE_MS = 30_000;

/** Runs the lint gate's test-hygiene check over `files` (paths under the root). */
async function hygiene(files: Readonly<Record<string, string>>) {
  const root = lastingTempDir("devd-test-", () => {});
  for (const path of ["scripts/lint.sh", "lint/test-hygiene.ts", "lint/real-clock-lists.ts"]) {
    // The lists are a module of the check; a tree that predates them has none to copy.
    if (!existsSync(join(REPO_ROOT, path))) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(join(REPO_ROOT, path), join(root, path));
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const res = await exec({
    cmd: "bash",
    args: [join(root, "scripts/lint.sh")],
    purpose: "test: the test-hygiene lint check",
    timeoutMs: GATE_MS,
    cwd: root,
    env: childEnv(
      lastingTempDir("devd-test-", () => {}),
      { LINT_CHECKS: "test-hygiene", BUN: process.execPath },
    ),
  });
  return { code: res.exitCode, output: `${res.stdout}\n${res.stderr}` };
}

/** A literal temp path, put together so this file itself holds none. */
const TMP = ["", "tmp", "x"].join("/");
/** The start of a template's temp path, put together the same way. */
const TMP_DIR = ["", "tmp", ""].join("/");

// The real clock's name, built in parts so this file does not itself name it.
const RC = ["system", "Clock"].join("");

// A shell sleep, built in parts so this file does not itself hold a real wait.
const SLP = ["sl", "eep 5"].join("");

const HEADER = 'import { expect, test } from "bun:test";\n';

/** One fixture per rule: the file, its text, and the `file:line rule` the gate must name. */
const RULES: readonly { rule: string; path: string; text: string; finding: string }[] = [
  {
    rule: "timing (sleep imported from bun)",
    path: "test/a.test.ts",
    text: `${HEADER}import { sleep } from "bun";\ntest("t", async () => {\n  await sleep(1);\n  expect(1).toBe(1);\n});\n`,
    finding: "test/a.test.ts:4 timing",
  },
  {
    rule: "timing (setTimeout renamed from node:timers/promises)",
    path: "test/a.test.ts",
    text: `${HEADER}import { setTimeout as wait } from "node:timers/promises";\ntest("t", async () => {\n  await wait(5);\n  expect(1).toBe(1);\n});\n`,
    finding: "test/a.test.ts:4 timing",
  },
  {
    rule: "timing (a timers namespace)",
    path: "test/a.test.ts",
    text: `${HEADER}import * as timers from "node:timers";\ntest("t", () => {\n  timers.setInterval(() => {}, 5);\n  expect(1).toBe(1);\n});\n`,
    finding: "test/a.test.ts:4 timing",
  },
  {
    rule: "timing (globalThis.setTimeout)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", () => {\n  globalThis.setTimeout(() => {}, 5);\n  expect(1).toBe(1);\n});\n`,
    finding: "test/a.test.ts:3 timing",
  },
  {
    rule: "timing (sleep destructured from Bun)",
    path: "test/a.test.ts",
    text: `${HEADER}const { sleep } = Bun;\ntest("t", async () => {\n  await sleep(1);\n  expect(1).toBe(1);\n});\n`,
    finding: "test/a.test.ts:4 timing",
  },
  {
    rule: "timing (now destructured from performance under another name)",
    path: "test/a.test.ts",
    text: `${HEADER}const { now: tick } = performance;\ntest("t", () => {\n  expect(tick()).toBeGreaterThan(0);\n});\n`,
    finding: "test/a.test.ts:4 timing",
  },
  {
    rule: "timing (a local alias of Date.now)",
    path: "test/a.test.ts",
    text: `${HEADER}const now = Date.now;\nconst later = now;\ntest("t", () => {\n  expect(later()).toBeGreaterThan(0);\n});\n`,
    finding: "test/a.test.ts:5 timing",
  },
  {
    rule: "timing (new Date())",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", () => {\n  expect(new Date().getTime()).toBeGreaterThan(0);\n});\n`,
    finding: "test/a.test.ts:3 timing",
  },
  {
    rule: "timing (process.hrtime)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", () => {\n  expect(process.hrtime.bigint() > 0n).toBe(true);\n});\n`,
    finding: "test/a.test.ts:3 timing",
  },
  {
    rule: "timing (Bun.nanoseconds)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", () => {\n  expect(Bun.nanoseconds()).toBeGreaterThan(0);\n});\n`,
    finding: "test/a.test.ts:3 timing",
  },
  {
    rule: "no-timeout (exec through a namespace import)",
    path: "test/a.test.ts",
    text: `${HEADER}import * as cli from "./helpers/cli.ts";\ntest("t", async () => {\n  const res = await cli.exec({ cmd: "true", purpose: "p" });\n  expect(res.exitCode).toBe(0);\n});\n`,
    finding: "test/a.test.ts:4 no-timeout",
  },
  {
    rule: "no-timeout (exec through a local alias)",
    path: "test/a.test.ts",
    text: `${HEADER}import { exec } from "./helpers/cli.ts";\nconst start = exec;\ntest("t", async () => {\n  const res = await start({ cmd: "true", purpose: "p" });\n  expect(res.exitCode).toBe(0);\n});\n`,
    finding: "test/a.test.ts:5 no-timeout",
  },
  {
    rule: "direct-spawn (Bun.spawn)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", async () => {\n  expect(await Bun.spawn(["true"]).exited).toBe(0);\n});\n`,
    finding: "test/a.test.ts:3 direct-spawn",
  },
  {
    rule: "direct-spawn (spawnSync imported from bun)",
    path: "test/a.test.ts",
    text: `${HEADER}import { spawnSync } from "bun";\ntest("t", () => {\n  expect(spawnSync(["true"]).exitCode).toBe(0);\n});\n`,
    finding: "test/a.test.ts:4 direct-spawn",
  },
  {
    rule: "temp-dir (a template that starts with the system temp path)",
    path: "test/a.test.ts",
    text: `${HEADER}const name = "x";\nconst dir = \`${TMP_DIR}\${name}\`;\ntest("t", () => expect(dir).toBeDefined());\n`,
    finding: "test/a.test.ts:3 temp-dir",
  },
  {
    rule: "swallowed-catch (a catch block that returns a value)",
    path: "test/helpers/h.ts",
    text: 'export function read(f: () => string): string {\n  try {\n    return f();\n  } catch {\n    return "";\n  }\n}\n',
    finding: "test/helpers/h.ts:4 swallowed-catch",
  },
  {
    rule: "temp-dir (mkdtemp)",
    path: "test/a.test.ts",
    text: `${HEADER}import { mkdtempSync } from "node:fs";\ntest("t", () => expect(mkdtempSync("d")).toBeDefined());\n`,
    finding: "test/a.test.ts:3 temp-dir",
  },
  {
    rule: "temp-dir (os.tmpdir)",
    path: "test/a.test.ts",
    text: `${HEADER}import os from "node:os";\nconst dir = os.tmpdir();\ntest("t", () => expect(dir).toBeDefined());\n`,
    finding: "test/a.test.ts:3 temp-dir",
  },
  {
    rule: "temp-dir (a literal path)",
    path: "test/a.test.ts",
    text: `${HEADER}const dir = "${TMP}";\ntest("t", () => expect(dir).toBeDefined());\n`,
    finding: "test/a.test.ts:2 temp-dir",
  },
  {
    rule: "timing (Bun.sleep)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", async () => {\n  await Bun.sleep(10);\n  expect(1).toBe(1);\n});\n`,
    finding: "test/a.test.ts:3 timing",
  },
  {
    rule: "timing (performance.now in an assertion)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", () => {\n  const t0 = 0;\n  expect(performance.now() - t0).toBeLessThan(5000);\n});\n`,
    finding: "test/a.test.ts:4 timing",
  },
  {
    rule: "timing (Date.now comparison)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", () => {\n  expect(Date.now() > 0).toBe(true);\n});\n`,
    finding: "test/a.test.ts:3 timing",
  },
  {
    rule: "timing (setTimeout)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", async () => {\n  await new Promise((r) => setTimeout(r, 5));\n  expect(1).toBe(1);\n});\n`,
    finding: "test/a.test.ts:3 timing",
  },
  {
    rule: "no-timeout (exec without timeoutMs)",
    path: "test/a.test.ts",
    text: `${HEADER}import { exec } from "./helpers/cli.ts";\ntest("t", async () => {\n  const res = await exec({ cmd: "true", purpose: "p" });\n  expect(res.exitCode).toBe(0);\n});\n`,
    finding: "test/a.test.ts:4 no-timeout",
  },
  {
    rule: "no-timeout (run of a request built elsewhere)",
    path: "test/a.test.ts",
    text: `${HEADER}import { run as start } from "../src/core/run.ts";\nconst req = { cmd: "true", purpose: "p", timeoutMs: 1 };\ntest("t", async () => {\n  expect(await start(req, deps)).toBeDefined();\n});\n`,
    finding: "test/a.test.ts:5 no-timeout",
  },
  {
    rule: "child-env (an env literal for a child)",
    path: "test/a.test.ts",
    text: `${HEADER}import { exec } from "./helpers/cli.ts";\ntest("t", async () => {\n  const res = await exec({\n    cmd: "true",\n    purpose: "p",\n    timeoutMs: 1000,\n    env: { HOME: "/h", PATH: "/usr/bin" },\n  });\n  expect(res.exitCode).toBe(0);\n});\n`,
    finding: "test/a.test.ts:8 child-env",
  },
  {
    rule: "swallowed-catch",
    path: "test/helpers/h.ts",
    text: 'export const read = (p: Promise<string>) => p.catch(() => "");\n',
    finding: "test/helpers/h.ts:1 swallowed-catch",
  },
  {
    rule: "heavy-concurrent",
    path: "test/a.test.ts",
    text: `${HEADER}import { buildHostBinary } from "./helpers/cli.ts";\ntest.concurrent("t", async () => {\n  expect(await buildHostBinary()).toBeDefined();\n});\n`,
    finding: "test/a.test.ts:3 heavy-concurrent",
  },
  {
    rule: "machine-env (process.env.PATH)",
    path: "test/a.test.ts",
    text: `${HEADER}const env = { PATH: process.env.PATH ?? "" };\ntest("t", () => expect(env).toBeDefined());\n`,
    finding: "test/a.test.ts:2 machine-env",
  },
  {
    rule: "machine-env (process.env spread into a child env)",
    path: "test/a.test.ts",
    text: `${HEADER}const req = { cmd: "x", env: { ...process.env, A: "1" } };\ntest("t", () => expect(req).toBeDefined());\n`,
    finding: "test/a.test.ts:2 machine-env",
  },
  {
    rule: "real-deadline (a timeoutMs literal of 500 or more)",
    path: "test/integration/a.test.ts",
    text: `${HEADER}import { exec } from "../helpers/cli.ts";\ntest("t", async () => {\n  const res = await exec({ cmd: "true", purpose: "p", timeoutMs: 5000 });\n  expect(res.exitCode).toBe(0);\n});\n`,
    finding: "test/integration/a.test.ts:4 real-deadline",
  },
  {
    rule: "real-deadline (a shell sleep in a template)",
    path: "test/integration/a.test.ts",
    text: `${HEADER}test("t", () => {\n  const script = \`echo up\\n${SLP}\\n\`;\n  expect(script).toBeDefined();\n});\n`,
    finding: "test/integration/a.test.ts:3 real-deadline",
  },
  {
    rule: "real-deadline (a shell sleep in a string)",
    path: "test/unit/a.test.ts",
    text: `${HEADER}test("t", () => {\n  const args = ["-c", "${SLP} & wait"];\n  expect(args).toBeDefined();\n});\n`,
    finding: "test/unit/a.test.ts:3 real-deadline",
  },
  {
    rule: "real-clock (an import)",
    path: "test/a.test.ts",
    text: `${HEADER}import { ${RC} } from "../src/core/clock.ts";\ntest("t", () => expect(1).toBe(1));\n`,
    finding: "test/a.test.ts:2 real-clock",
  },
  {
    rule: "real-clock (an alias)",
    path: "test/a.test.ts",
    text: `${HEADER}const c = ${RC};\ntest("t", () => expect(c.now()).toBe(1));\n`,
    finding: "test/a.test.ts:2 real-clock",
  },
  {
    rule: "real-clock (a destructuring)",
    path: "test/a.test.ts",
    text: `${HEADER}const { now } = ${RC};\ntest("t", () => expect(now()).toBe(1));\n`,
    finding: "test/a.test.ts:2 real-clock",
  },
  {
    rule: "real-clock (a computed namespace reference)",
    path: "test/a.test.ts",
    text: `${HEADER}import * as clocks from "../src/core/clock.ts";\nconst c = clocks["${RC}"];\ntest("t", async () => {\n  await c.sleep(1);\n});\n`,
    finding: "test/a.test.ts:3 real-clock",
  },
  {
    rule: "real-clock (a call to sleep)",
    path: "test/a.test.ts",
    text: `${HEADER}test("t", async () => {\n  await ${RC}.sleep(1);\n});\n`,
    finding: "test/a.test.ts:3 real-clock",
  },
];

// Two probes that the real runner schedules on its own, first in the file so that the
// concurrency cap holds both from the start: if the file's concurrent cases
// run together, both start before either ends.
const stamps: { name: string; start: number; end: number }[] = [];
const probe = async (name: string) => {
  const start = realClock.now();
  await realClock.sleep(50);
  stamps.push({ name, start, end: realClock.now() });
};

test.concurrent("probe A overlaps probe B", () => probe("A"));
test.concurrent("probe B overlaps probe A", () => probe("B"));

afterAll(() => {
  expect(stamps).toHaveLength(2);
  const [a, b] = stamps;
  expect(Math.max(a?.start ?? 0, b?.start ?? 0)).toBeLessThan(Math.min(a?.end ?? 0, b?.end ?? 0));
});

describe("test-hygiene in the lint gate", () => {
  test.concurrent("a clean test tree passes", async () => {
    const r = await hygiene({
      "test/a.test.ts": `${HEADER}test("t", () => expect(1).toBe(1));\n`,
    });
    expect(r.output).toContain("lint summary: test-hygiene=PASS");
    expect(r.code).toBe(0);
  });

  test.concurrent("rejects each rule's fixture, each in its own file, with exactly one finding each", async () => {
    // One gate run for all the fixtures: fixture i is renamed to its own file, so each
    // finding is named by that file and must be the only one there.
    const files: Record<string, string> = {};
    const expected: string[] = [];
    for (const [i, c] of RULES.entries()) {
      const path = c.path.replace(/(\.test)?\.ts$/, `-${i}$&`);
      files[path] = c.text;
      expected.push(c.finding.replace(c.path, path));
    }
    const r = await hygiene(files);
    const found = r.output.split("\n").filter((l) => /^test\/\S+:\d+ [\w-]+: /.test(l));
    expect(found.map((l) => l.replace(/: .*$/, "")).sort()).toEqual(expected.sort());
    expect(r.output).toContain("lint summary: test-hygiene=FAIL");
    expect(r.code).toBe(1);
  });

  test.concurrent("what each rule allows passes: the helpers' own files, a rethrow, a written timeout, a reasoned exception", async () => {
    const r = await hygiene({
      "test/helpers/tmp.ts": `import { mkdtempSync } from "node:fs";\nimport { tmpdir } from "node:os";\nexport const make = () => mkdtempSync(tmpdir());\n`,
      "test/helpers/env.ts": "export const path = process.env.PATH;\n",
      "test/helpers/h.ts": `export const read = (p: Promise<string>) =>\n  p.catch((e) => {\n    throw new Error(String(e));\n  });\n`,
      "test/a.test.ts": `${HEADER}import { exec } from "./helpers/cli.ts";\n// a comment that names ${TMP} is not a path\ntest.concurrent("t", async () => {\n  const res = await exec({ cmd: "true", purpose: "p", timeoutMs: 1000, env: childEnv("/h") });\n  expect(res.exitCode).toBe(0);\n  // hygiene-allow timing: the code under test keeps real time.\n  expect(performance.now()).toBeGreaterThan(0);\n});\n`,
      "test/b.test.ts": `${HEADER}const env = { ...process.env };\ntest("t", () => expect(env).toBeDefined());\n`,
    });
    expect(r.output).toContain("lint summary: test-hygiene=PASS");
    expect(r.code).toBe(0);
  });

  test.concurrent("real-deadline: a reasoned comment lets a real wait through; short waits and other trees need none", async () => {
    const r = await hygiene({
      "test/integration/a.test.ts": `${HEADER}import { exec } from "../helpers/cli.ts";\ntest("t", async () => {\n  // hygiene-allow real-deadline: a kill limit for a child that ends at once.\n  const res = await exec({ cmd: "true", purpose: "p", timeoutMs: 5000 });\n  // hygiene-allow real-deadline: the child hangs until the test kills it.\n  const hang = \`${SLP}\`;\n  const poll = "sleep 0.05";\n  const quick = await exec({ cmd: "true", purpose: "p", timeoutMs: 100 });\n  expect([res.exitCode, hang, poll, quick.exitCode]).toBeDefined();\n});\n`,
      "test/helpers/h.ts": `export const slow = { timeoutMs: 5000, script: "${SLP}" };\n`,
      "test/live/a.live.ts": `export const live = { timeoutMs: 600000 };\n`,
    });
    expect(r.output).toContain("lint summary: test-hygiene=PASS");
    expect(r.code).toBe(0);
  });

  test.concurrent("real-deadline: a comment without a reason, or for another rule, does not count", async () => {
    const r = await hygiene({
      "test/integration/a.test.ts": `export const a = {\n  // hygiene-allow real-deadline:\n  timeoutMs: 5000,\n};\n`,
      "test/integration/b.test.ts": `export const b = {\n  // hygiene-allow timing: not this rule.\n  timeoutMs: 5000,\n};\n`,
    });
    expect(r.output).toContain("test/integration/a.test.ts:3 real-deadline");
    expect(r.output).toContain("test/integration/b.test.ts:3 real-deadline");
    expect(r.code).toBe(1);
  });

  test.concurrent("an exception without a reason does not count", async () => {
    const r = await hygiene({
      "test/a.test.ts": `${HEADER}test("t", async () => {\n  // hygiene-allow timing:\n  await Bun.sleep(1);\n  expect(1).toBe(1);\n});\n`,
    });
    expect(r.output).toContain("test/a.test.ts:4 timing");
    expect(r.code).toBe(1);
  });

  test.concurrent(
    "real-clock: every form passes at every allowed path, and is flagged at an unlisted one",
    async () => {
      expect(existsSync(join(REPO_ROOT, "lint/real-clock-lists.ts"))).toBe(true);
      const { REAL_CLOCK_ALLOWED } = await import("../../../lint/real-clock-lists.ts");
      // All five forms in one file: an import, an alias, a destructuring, a sleep call
      // and a computed namespace reference with its alias.
      const forms = [
        `import { ${RC} } from "../src/core/clock.ts";`,
        'import * as clocks from "../src/core/clock.ts";',
        `const c = ${RC};`,
        `const { now } = ${RC};`,
        `export const a = ${RC}.sleep(1);`,
        `const d = clocks["${RC}"];`,
        "export const b = [c, now, d.sleep(1)];",
        "",
      ].join("\n");
      const allowed = [...REAL_CLOCK_ALLOWED];
      // One gate run over every allowed path and one unlisted path. The unlisted path
      // is flagged on every form and no allowed path is: a path wrongly flagged shows up here.
      const files: Record<string, string> = { "test/unlisted.test.ts": forms };
      for (const path of allowed) files[path] = forms;
      files["test/a.test.ts"] =
        `${HEADER}declare const clock: { sleep(ms: number): Promise<void> };\ntest("t", async () => {\n  await clock.sleep(25);\n  expect(1).toBe(1);\n});\n`;
      const r = await hygiene(files);
      const flagged = r.output
        .split("\n")
        .filter((l) => / real-clock: /.test(l))
        .map((l) => l.split(":")[0]);
      expect(new Set(flagged)).toEqual(new Set(["test/unlisted.test.ts"]));
      expect(flagged.length).toBeGreaterThan(0);
      expect(r.code).toBe(1);
    },
    GATE_MS + 5_000,
  );

  test.concurrent("the real-clock lists: the allowlist is fixed and no other test names the real clock", async () => {
    // Imported here so a tree without the lists fails this test by assertion.
    expect(existsSync(join(REPO_ROOT, "lint/real-clock-lists.ts"))).toBe(true);
    const { REAL_CLOCK_ALLOWED } = await import("../../../lint/real-clock-lists.ts");
    expect([...REAL_CLOCK_ALLOWED].sort()).toEqual(
      [
        "test/fixtures/detached-recovery-entry.fixture.ts",
        "test/integration/cli/detached-recovery-process.test.ts",
        "test/helpers/proc.ts",
        "test/helpers/race.ts",
        "test/helpers/env.ts",
        "test/helpers/cli.ts",
        "test/helpers/engineer-repo.ts",
        "test/helpers/supervised-clock.ts",
        "test/helpers/backup-writer.worker.ts",
        "test/integration/core/lock-contender.worker.ts",
        "test/integration/core/lock-holder.worker.ts",
        "test/integration/gates/review-cli.worker.ts",
        "test/integration/messages/answer-race.worker.ts",
        "test/integration/sessions/done-detach.worker.ts",
        "test/integration/sessions/trust.worker.ts",
        "test/integration/sessions/versions.worker.ts",
      ].sort(),
    );
    expect(REAL_CLOCK_ALLOWED).toHaveLength(16);
    // Only the allowlisted files under test/ name the real clock.
    const found = await exec({
      cmd: "grep",
      args: ["-rlw", RC, "test"],
      purpose: "test: list the files that name the real clock",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 30_000,
      cwd: REPO_ROOT,
      env: childEnv(lastingTempDir("devd-test-", () => {})),
    });
    const files = found.stdout.split("\n").filter((l) => l !== "");
    expect(files.sort()).toEqual([...REAL_CLOCK_ALLOWED].sort());
  }, 45_000);
});
