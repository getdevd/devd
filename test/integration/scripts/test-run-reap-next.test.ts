/**
 * scripts/test-run.sh with DEVD_TEST_RUN_LIB=1: reap_next frees whichever slot has ended or
 * is past its deadline, not the oldest, and default_file_jobs picks the number of slots.
 * The cases source the gate's functions and run small children; no gate run starts.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/test-run.sh");
const OLD = "test/integration/old.test.ts";
const NEW = "test/integration/new.test.ts";

/** Runs `body` (shell) in a shell that sourced the gate's functions, with a private report. */
async function inGate(body: string) {
  const dir = tempDir();
  mkdirSync(join(dir, "home"));
  const r = await exec({
    cmd: "bash",
    args: [
      "-c",
      [
        `source "${SCRIPT}"`,
        `integration_report="${dir}/integration.tsv"`,
        ': >"$integration_report"',
        body,
      ].join("\n"),
    ],
    purpose: "test: source the test gate and call its slot functions",
    // hygiene-allow real-deadline: a bound on a shell that sources the gate and runs small children.
    timeoutMs: 20_000,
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

/** Starts `cmd` as a slot with the deadline (seconds) and adds it to `running` under `file`. */
const start = (file: string, deadline: number, cmd: string) =>
  [
    'slot_out="$state/slot-$((slots + 1))/out"',
    `mkdir -p "\${slot_out%/out}"`,
    `supervise_start ${deadline} ${JSON.stringify(file)} sh -c '${cmd}'`,
    `running+=("$slot_id|${file}|${deadline * 1000}|${deadline}")`,
  ].join("\n");

describe("scripts/test-run.sh reap_next", () => {
  test("a newer file that has ended is reaped while the oldest still runs", async () => {
    const r = await inGate(
      [
        // The oldest file runs far longer than the case; the newer one ends at once.
        // hygiene-allow real-deadline: a stand-in for a file that runs long; the case kills it.
        start(OLD, 30, "sleep 8"),
        start(NEW, 30, "exit 0"),
        "reap_next",
        `echo "left=\${#running[@]}"`,
        'echo "rows=$(cut -f1 "$integration_report" | tr "\\n" ,)"',
        // Stop the oldest child so the shell can end.
        'kill -KILL -- "-$(cut -d" " -f1 "$state/slot-1/leader")" 2>/dev/null',
      ].join("\n"),
    );
    expect(r.out).toContain("left=1");
    expect(r.out).toContain(`rows=${NEW},`);
  });

  test("a hung file behind the oldest is killed at its own deadline while the oldest still runs", async () => {
    const r = await inGate(
      [
        // hygiene-allow real-deadline: the 1 s slot deadline is the point of the case; the 8 s file stands for a long run that the case kills.
        start(OLD, 30, "sleep 8"),
        // hygiene-allow real-deadline: a hung file that the 1 s deadline must kill.
        start(NEW, 1, "sleep 1000"),
        "SECONDS=0",
        "reap_next",
        `echo "left=\${#running[@]} waited=$SECONDS"`,
        'echo "rows=$(cut -f1,4 "$integration_report" | tr "\\t\\n" " ,")"',
        'kill -KILL -- "-$(cut -d" " -f1 "$state/slot-1/leader")" 2>/dev/null',
      ].join("\n"),
    );
    expect(r.out).toContain("left=1");
    const waited = Number(/waited=(\d+)/.exec(r.out)?.[1] ?? "99");
    expect(waited).toBeLessThanOrEqual(2);
    expect(r.out).toContain(`rows=${NEW} killed,`);
  });
});

describe("scripts/test-run.sh default_file_jobs", () => {
  test("one per core from 8 up, half below, at least one", async () => {
    const r = await inGate(
      'for c in 1 2 3 4 7 8 12 16; do echo "$c=$(default_file_jobs "$c")"; done',
    );
    expect(r.out.split("\n").filter((l) => /^\d+=/.test(l))).toEqual([
      "1=1",
      "2=1",
      "3=1",
      "4=2",
      "7=3",
      "8=8",
      "12=12",
      "16=16",
    ]);
  });
});
