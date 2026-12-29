/** scripts/test-run.sh light batching: light files share one bun process, at most 10 to a batch. */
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
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

/** Each gate call is cut off at 20 s. */
const RUN_MS = 20_000;
/** The longest `git init` may take. */
const GIT_MS = 5_000;
const BUILD_STUB = 'printf "#!/bin/sh\\n" > "$1"';

type Row = { file: string; budget_s: number; light?: boolean };
type Ran = {
  code: number | null;
  out: string;
  report: string[][];
  reports: string;
  executed: string[];
};

/** The cases run at once, so their dirs live under one dir kept for the whole file. */
let casesDir: string | undefined;
let caseCount = 0;
function caseDir(): string {
  casesDir ??= lastingTempDir("devd-batch-cases-", () => {
    casesDir = undefined;
  });
  const dir = join(casesDir, String(caseCount++));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Runs the real script, as a full run, on a fake tree. `body` is the content of each test
 * file; `bun` is the program that runs them (a real bun, or a stub that logs its calls).
 */
async function gate(opts: {
  rows: readonly Row[];
  args?: readonly string[];
  body: (file: string) => string;
  bun?: string;
  env?: Record<string, string>;
  /** The deadline of the gate call. Default: RUN_MS. */
  timeoutMs?: number;
}): Promise<Ran> {
  const dir = caseDir();
  const root = join(dir, "root");
  for (const sub of ["scripts", "lint", "test/integration", "test/unit"])
    mkdirSync(join(root, sub), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/test-run.sh"), join(root, "scripts/test-run.sh"));
  cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  await exec({
    cmd: "git",
    args: ["init", "-q", root],
    purpose: "test: a git dir for the reports",
    timeoutMs: GIT_MS,
  });
  writeFileSync(
    join(root, "test/integration/manifest.json"),
    JSON.stringify(opts.rows.map((r) => ({ ...r, why: "a file for the batch test" }))),
  );
  for (const r of opts.rows) {
    mkdirSync(join(root, "test/integration", r.file, ".."), { recursive: true });
    writeFileSync(join(root, "test/integration", r.file), opts.body(r.file));
  }
  const home = join(dir, "home");
  mkdirSync(home);
  const ran = await exec({
    cmd: "bash",
    args: [join(root, "scripts/test-run.sh"), ...(opts.args ?? [])],
    purpose: "test: the test gate with light files",
    timeoutMs: opts.timeoutMs ?? RUN_MS,
    cwd: root,
    env: childEnv(home, {
      TMPDIR: dir,
      DEVD_TEST_RUN_BUN: opts.bun ?? process.execPath,
      DEVD_TEST_RUN_CORES: "4",
      DEVD_TEST_RUN_LOAD: "0.5",
      DEVD_TEST_RUN_ADMIT_WAIT: "0",
      DEVD_TEST_RUN_SNAP_CMD: "false",
      DEVD_TEST_RUN_LIMITS_CMD: "true",
      DEVD_TEST_RUN_BUILD_CMD: BUILD_STUB,
      ...opts.env,
    }),
  });
  const reports = join(root, ".git/devd-test-run");
  const tsv = join(reports, "integration.tsv");
  const report = existsSync(tsv)
    ? readFileSync(tsv, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t"))
    : [];
  const executed = join(root, "executed");
  return {
    code: ran.exitCode,
    out: ran.stdout + ran.stderr,
    report,
    reports,
    executed: existsSync(executed) ? readFileSync(executed, "utf8").trim().split("\n") : [],
  };
}

const PASSING = `import { expect, test } from "bun:test";\ntest("passes", () => expect(1).toBe(1));\n`;
const recording = (file: string) =>
  `import { appendFileSync } from "node:fs"; import { test } from "bun:test"; test("records execution", () => appendFileSync("executed", ${JSON.stringify(`${file}\n`)}));`;
const light = (n: number, budget_s = 3): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    file: `l${String(i).padStart(2, "0")}.test.ts`,
    budget_s,
    light: true,
  }));

describe("scripts/test-run.sh light batching", () => {
  test.concurrent("manual selected integration stays unbatched", async () => {
    const rows = light(3);
    const selected = rows.slice(0, 2).map((r) => `test/integration/${r.file}`);
    const r = await gate({ rows, body: recording, args: selected });
    expect(r.code).toBe(0);
    expect(r.report.map((row) => row[0]).sort()).toEqual(selected.sort());
    expect(r.executed.sort()).toEqual(
      rows
        .slice(0, 2)
        .map((row) => row.file)
        .sort(),
    );
    expect(r.report.map((row) => row[3])).toEqual(["pass", "pass"]);
  }, 40_000);

  test.concurrent("batched files are reported once each", async () => {
    const rows: Row[] = [...light(12), { file: "heavy.test.ts", budget_s: 5 }];
    const r = await gate({ rows, body: () => PASSING });
    expect(r.code).toBe(0);
    const names = r.report.map((c) => c[0]);
    expect(names.sort()).toEqual(rows.map((x) => `test/integration/${x.file}`).sort());
    for (const c of r.report) {
      if (c[0]?.includes("heavy")) expect(c[3]).toBe("pass");
      else {
        expect(c[1]).toBe("0.0");
        expect(c[3]).toBe("batched");
      }
    }
    // Two batches (10 and 2 files); each phases line holds the budget sum of its members.
    expect(r.out).toMatch(/batch:1 \(10 files\)\s+[\d.]+ s \(budget 30\.0 s\) pass/);
    expect(r.out).toMatch(/batch:2 \(2 files\)\s+[\d.]+ s \(budget 6\.0 s\) pass/);
  }, 40_000);

  test.concurrent("a failing batched member fails the run and is named", async () => {
    const r = await gate({
      rows: light(4),
      body: (f) =>
        f === "l02.test.ts"
          ? `import { expect, test } from "bun:test";\ntest("breaks", () => expect(1).toBe(2));\n`
          : PASSING,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("test/integration/l02.test.ts failed in batch:1");
    expect(r.out).not.toContain("test/integration/l01.test.ts failed");
    expect(r.report.find((c) => c[0]?.endsWith("l02.test.ts"))?.[3]).toBe("failed");
    expect(r.report.find((c) => c[0]?.endsWith("l01.test.ts"))?.[3]).toBe("batched");
  }, 40_000);

  test.concurrent("each failed batched member is reported with its own first failing test", async () => {
    const failing = (name: string) =>
      `import { expect, test } from "bun:test";\ntest("fine", () => {});\ntest("${name}", () => expect(1).toBe(2));\n`;
    const r = await gate({
      rows: light(4),
      body: (f) =>
        f === "l01.test.ts"
          ? failing("breaks one")
          : f === "l03.test.ts"
            ? failing("breaks three")
            : PASSING,
    });
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter((l) => l.startsWith("why: "))).toEqual([
      "why: test/integration/l01.test.ts: first failing test: breaks one",
      "why: test/integration/l03.test.ts: first failing test: breaks three",
    ]);
  }, 40_000);

  test.concurrent("a batch that a signal ends names every member with the reason crash", async () => {
    const r = await gate({
      rows: light(2),
      body: (f) => (f === "l01.test.ts" ? 'process.kill(process.pid, "SIGKILL");\n' : PASSING),
    });
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter((l) => l.startsWith("why: "))).toEqual([
      "why: test/integration/l00.test.ts: reason: crash",
      "why: test/integration/l01.test.ts: reason: crash",
    ]);
  }, 40_000);

  test.concurrent("a setup error is reported next to a named failure in one batch", async () => {
    const r = await gate({
      rows: light(3),
      body: (f) =>
        f === "l00.test.ts"
          ? `import { expect, test } from "bun:test";\ntest("breaks zero", () => expect(1).toBe(2));\n`
          : f === "l02.test.ts"
            ? 'throw new Error("no fixture");\n'
            : PASSING,
    });
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter((l) => l.startsWith("why: "))).toEqual([
      "why: test/integration/l00.test.ts: first failing test: breaks zero",
      "why: test/integration/l02.test.ts: reason: setup",
    ]);
  }, 40_000);

  test.concurrent("a crash is reported next to a named failure in one batch", async () => {
    const r = await gate({
      rows: light(3),
      body: (f) =>
        f === "l00.test.ts"
          ? `import { expect, test } from "bun:test";\ntest("breaks zero", () => expect(1).toBe(2));\n`
          : f === "l01.test.ts"
            ? 'process.kill(process.pid, "SIGKILL");\n'
            : PASSING,
    });
    expect(r.code).toBe(1);
    expect(r.out.split("\n").filter((l) => l.startsWith("why: "))).toEqual([
      "why: test/integration/l00.test.ts: first failing test: breaks zero",
      "why: test/integration/l01.test.ts: reason: crash",
      "why: test/integration/l02.test.ts: reason: crash",
    ]);
  }, 40_000);

  test.concurrent("reversed batch order fails a file that needs the order", async () => {
    // b reads a file that a writes: it passes only after a.
    const rows: Row[] = [
      { file: "a.test.ts", budget_s: 3, light: true },
      { file: "b.test.ts", budget_s: 3, light: true },
    ];
    const bodyFor = (mark: string) => (f: string) =>
      f === "a.test.ts"
        ? `import { writeFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("sets", () => writeFileSync(${JSON.stringify(mark)}, "a"));\n`
        : `import { existsSync } from "node:fs";\nimport { expect, test } from "bun:test";\ntest("needs a", () => expect(existsSync(${JSON.stringify(mark)})).toBe(true));\n`;
    const body = bodyFor(join(caseDir(), "mark"));
    const forward = await gate({ rows, body });
    expect({ code: forward.code, out: forward.code === 0 ? "" : forward.out }).toEqual({
      code: 0,
      out: "",
    });
    const reversed = await gate({
      rows,
      body: bodyFor(join(caseDir(), "mark")),
      env: { DEVD_TEST_RUN_BATCH_REVERSE: "1" },
    });
    expect({ code: reversed.code, out: reversed.out.slice(0, 1500) }).toMatchObject({ code: 1 });
    expect(reversed.out).toContain("test/integration/b.test.ts failed in batch:1");
  }, 60_000);

  test.concurrent(
    "batching cuts process starts",
    async () => {
      const all: Row[] = JSON.parse(
        readFileSync(join(REPO_ROOT, "test/integration/manifest.json"), "utf8"),
      );
      const lights = all.filter((r) => r.light === true);
      expect(lights.length).toBeGreaterThanOrEqual(10);
      // The real inventory: every integration file of the tree has a row, and the plan of batches of
      // at most 10 starts fewer processes than there are files.
      const onDisk = readdirSync(join(REPO_ROOT, "test/integration"), { recursive: true }).filter(
        (f) => /(\.test|_test|\.spec|_spec)\.ts$/.test(String(f)),
      );
      expect(all.map((row) => row.file).sort()).toEqual(onDisk.map(String).sort());
      const planned = all.length - lights.length + Math.ceil(lights.length / 10);
      expect(planned).toBeLessThan(all.length - lights.length / 2);
      // Exercise both full and partial batches plus heavy files through the real runner.
      const rows: Row[] = [
        ...light(12).map((row) => ({ ...row, file: `nested/${row.file}` })),
        { file: "nested/heavy-a.test.ts", budget_s: 5 },
        { file: "nested/heavy-b.test.ts", budget_s: 5 },
      ];
      const fixturePlanned = 4;
      const dir = caseDir();
      const log = join(dir, "starts");
      const bun = join(dir, "stub-bun");
      writeFileSync(
        bun,
        `#!/bin/sh\n[ "$1" = test ] && echo "$*" >> "${log}"\n[ "$1" = --version ] && echo 1.0\nexit 0\n`,
      );
      chmodSync(bun, 0o755);
      const r = await gate({ rows, body: () => "", bun });
      expect(r.code).toBe(0);
      const starts = readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l.includes("test/integration/"));
      // One process per heavy file and per batch of at most 10.
      expect(starts).toHaveLength(fixturePlanned);
      expect(starts.length).toBeLessThan(rows.length);
      for (const row of rows) {
        const path = `test/integration/${row.file}`;
        expect(
          starts.filter((line) => line.split(" ").some((arg) => arg.endsWith(path))),
        ).toHaveLength(1);
      }
      const lightCounts = starts
        .map((line) => line.split(" ").filter((arg) => /nested\/l\d+\.test\.ts$/.test(arg)).length)
        .filter((count) => count > 0)
        .sort((a, b) => b - a);
      expect(lightCounts).toEqual([10, 2]);
      for (const file of ["heavy-a.test.ts", "heavy-b.test.ts"]) {
        const heavy = starts.find((line) => line.includes(file));
        expect(heavy?.split(" ").filter((arg) => arg.includes("test/integration/"))).toHaveLength(
          1,
        );
      }
      expect(r.report.map((line) => line[0]).sort()).toEqual(
        rows.map((row) => `test/integration/${row.file}`).sort(),
      );
    },
    GIT_MS + RUN_MS + 10_000,
  );
});
