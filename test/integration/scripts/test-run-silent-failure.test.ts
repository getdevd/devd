/**
 * scripts/test-run.sh with DEVD_TEST_RUN_LIB=1: a file that fails with no failing test named
 * gets the tail of its output in the failure summary. The cases source the gate's functions
 * and run small children; no gate run starts.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/test-run.sh");
const FILE = "test/integration/quiet.test.ts";

/**
 * Runs `child` (a shell command) as a gate slot, reaps it with the gate's own reap_file (or
 * reap_batch, for a batch of one member), then prints the gate's report. The slot deadline
 * is 5 s, under the 10 s bound of the shell, so the gate reaps the child before the bound.
 */
async function summary(child: string, batch = false) {
  const dir = tempDir();
  mkdirSync(join(dir, "home"));
  const name = batch ? "batch:1" : FILE;
  const r = await exec({
    cmd: "bash",
    args: [
      "-c",
      [
        `source "${SCRIPT}"`,
        'slot_out="$state/slot-1/out"',
        'mkdir -p "$state/slot-1"',
        `supervise_start 5 quiet sh -c '${child}'`,
        batch ? `printf '%s\\t1\\n' "${FILE}" >"$state/slot-1/members"` : ":",
        `running+=("$slot_id|${name}|5000|5")`,
        // The gate that runs this test keeps its own report file: write to a private one.
        `integration_report="${dir}/integration.tsv"`,
        ': >"$integration_report"',
        "reap_file",
        "report",
        "echo rc=$?",
      ].join("\n"),
    ],
    purpose: "test: source the test gate, reap one child and print its failure summary",
    // hygiene-allow real-deadline: a bound on a shell that sources the gate and reaps one small child.
    timeoutMs: 10_000,
    cwd: REPO_ROOT,
    env: childEnv(join(dir, "home"), {
      TMPDIR: dir,
      DEVD_TEST_RUN_LIB: "1",
      DEVD_TEST_RUN_LIMITS_CMD: "true",
      DEVD_GATE_LOCK: join(dir, "gate.lock"),
    }),
  });
  return { out: r.stdout, code: r.exitCode };
}

/** The gate's report: the text after the output of the file, which reap_file prints first. */
const report = (out: string): string => out.slice(out.indexOf("== report =="));

const tailBlock = (out: string): string[] => {
  const lines = report(out).split("\n");
  const at = lines.findIndex((l) => l.startsWith("output of "));
  return at < 0 ? [] : lines.slice(at).filter((l, i) => i === 0 || l.startsWith("  | "));
};

const seq = (n: number, to: string) =>
  `i=1; while [ $i -le ${n} ]; do echo "line $i" >${to}; i=$((i+1)); done`;

describe("scripts/test-run.sh output tail", () => {
  test("a silent failure shows the last 20 lines of stderr and names the file", async () => {
    const r = await summary(`${seq(30, "&2")}; exit 1`);
    const block = tailBlock(r.out);
    expect(block.length).toBeGreaterThan(0);
    expect(block.join("\n")).toContain(FILE);
    expect(block.slice(1)).toEqual(Array.from({ length: 20 }, (_, i) => `  | line ${i + 11}`));
    expect(report(r.out)).not.toContain("line 10");
    expect(r.out).toContain("rc=1");
  });

  test("stdout and stderr lines keep their arrival order", async () => {
    const r = await summary("echo a1; echo b2 >&2; echo c3; echo d4 >&2; exit 1");
    expect(tailBlock(r.out).slice(1)).toEqual(["  | a1", "  | b2", "  | c3", "  | d4"]);
  });

  test("a 5-line output is shown in full", async () => {
    const r = await summary(`${seq(5, "&2")}; exit 1`);
    expect(tailBlock(r.out).slice(1)).toEqual([1, 2, 3, 4, 5].map((n) => `  | line ${n}`));
  });

  test("a file ended by a signal is named with the signal and its tail", async () => {
    const r = await summary("echo last words >&2; kill -9 $$");
    const block = tailBlock(r.out);
    expect(block.length).toBeGreaterThan(0);
    expect(block.join("\n")).toContain(FILE);
    expect(block.join("\n")).toContain("SIGKILL");
    expect(block).toContain("  | last words");
  });

  test("a file that names its failing test gets no tail block", async () => {
    const r = await summary('echo "(fail) breaks second [1.00ms]"; exit 1');
    expect(r.out).toContain(`why: ${FILE}: first failing test: breaks second`);
    expect(tailBlock(r.out)).toEqual([]);
    expect(r.out).toContain("rc=1");
  });

  test("a batch that fails with no member named shows the end of its output", async () => {
    const r = await summary(`${seq(30, "&2")}; exit 1`, true);
    const block = tailBlock(r.out);
    expect(block.length).toBeGreaterThan(0);
    expect(block.join("\n")).toContain("batch");
    expect(block.slice(1)).toEqual(Array.from({ length: 20 }, (_, i) => `  | line ${i + 11}`));
    expect(r.out).toContain("rc=1");
  });

  test("a file that exits 0 adds nothing to the summary", async () => {
    const r = await summary("echo fine");
    expect(report(r.out)).not.toContain("why: ");
    expect(report(r.out)).not.toContain("output of ");
    expect(r.out).toContain("test-run passed");
  });
});
