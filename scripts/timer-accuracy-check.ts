// Real run: the poll timer that "devd poll --install" writes starts at its set interval.
//
// usage: bun scripts/timer-accuracy-check.ts --out DIR [--installed] [--base REV]
//
// Runs "devd poll --install" in a scratch home whose config sets a poll interval of 20 s. A
// stand-in systemctl is first on PATH, so the timers of this machine stay as they are. The lines
// of the Timer section of the written devd-poll.timer start one transient user timer through the
// real systemd-run. Its job only writes the time. The script stops the unit at the end. It runs
// the base commit (--base, default: the parent of the commit that added this script) and then the
// head commit, never both at once. The base gaps are diagnostic only. Every head gap must be
// less than 30 s.
//
// --installed: uses the installed `devd`, no base run.
//
// The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1, 2 (usage).
// biome-ignore lint/style/noRestrictedImports: a check script must run git, systemd and devd itself.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { systemClock } from "../src/core/clock.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/timer-accuracy-check.ts --out DIR [--installed] [--base REV]");
  process.exit(2);
}
const out = resolve(outArg);
const installed = argv.includes("--installed");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const finish = (result: "PASS" | "FAIL"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : 1);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};
const run = (cmd: string[], o: { cwd?: string; env?: Record<string, string> } = {}) => {
  const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd: o.cwd ?? here,
    env: { ...process.env, ...o.env },
    encoding: "utf8",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

const INTERVAL = 20;
const STARTS = 5; // 5 starts give 4 gaps
const LIMIT = 30;
const TAG = crypto.randomUUID().slice(-12);

/** Installs in a scratch home and returns the lines of the Timer section of devd-poll.timer. */
function installIn(label: string, devdCmd: string[]): string[] {
  const root = join(out, label);
  const home = join(root, "home");
  const stubs = join(root, "bin");
  mkdirSync(join(home, ".devd"), { recursive: true });
  mkdirSync(stubs, { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ tick: { interval_seconds: INTERVAL } }),
  );
  for (const name of ["systemctl", "devd"]) {
    if (name === "devd" && installed) continue;
    writeFileSync(join(stubs, name), "#!/bin/sh\nexit 0\n");
    chmodSync(join(stubs, name), 0o755);
  }
  const r = run([...devdCmd, "poll", "--install"], {
    env: {
      HOME: home,
      DEVD_HOME: join(home, ".devd"),
      DEVD_TIMER_PLATFORM: "linux",
      PATH: `${stubs}:${process.env.PATH ?? ""}`,
    },
  });
  check(r.code === 0, `${label}: devd poll --install exits 0${r.code === 0 ? "" : ` (${r.err})`}`);
  const file = join(home, ".config", "systemd", "user", "devd-poll.timer");
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const section = (text.split("[Timer]\n")[1] ?? "").split("\n\n")[0] ?? "";
  return section.split("\n").filter((l) => l !== "");
}

/** Starts a transient timer with the lines, collects `STARTS` start times, stops the unit. */
async function measure(label: string, timerLines: string[]): Promise<number[]> {
  say(`${label}: Timer section: ${timerLines.join(" | ")}`);
  const unit = `devd-timer-accuracy-${label}-${TAG}`;
  const stamps = join(out, label, "starts.txt");
  writeFileSync(stamps, "");
  // OnBootSec has passed long ago, and Unit= is the transient service itself.
  const props = timerLines
    .filter((l) => !l.startsWith("OnBootSec=") && !l.startsWith("Unit="))
    .map((l) => `--timer-property=${l}`);
  const started = run([
    "systemd-run",
    "--user",
    `--unit=${unit}`,
    "--on-active=1",
    ...props,
    "/bin/sh",
    "-c",
    `date +%s.%N >> ${stamps}`,
  ]);
  check(
    started.code === 0,
    `${label}: systemd-run starts the unit${started.code === 0 ? "" : ` (${started.err})`}`,
  );
  const times: number[] = [];
  try {
    const deadline = systemClock.now() + (STARTS * 130 + 30) * 1000;
    while (systemClock.now() < deadline && started.code === 0) {
      const got = readFileSync(stamps, "utf8").split("\n").filter(Boolean).map(Number);
      times.splice(0, times.length, ...got);
      if (got.length >= STARTS) break;
      await systemClock.sleep(1000);
    }
  } finally {
    // One stop per unit: a stop that names a service which is not loaded fails and stops nothing.
    run(["systemctl", "--user", "stop", `${unit}.timer`]);
    run(["systemctl", "--user", "stop", `${unit}.service`]);
    // The service may be gone already, so the proof is a read that says neither unit is active.
    // A read that fails (the user bus is down) proves nothing and counts as not stopped.
    const unconfirmed = ["timer", "service"].filter((kind) => {
      const shown = run([
        "systemctl",
        "--user",
        "show",
        "-p",
        "ActiveState",
        "--value",
        `${unit}.${kind}`,
      ]);
      return shown.code !== 0 || !["inactive", "failed"].includes(shown.out);
    });
    if (unconfirmed.length > 0) {
      say(`${label}: the stop of ${unit} is not confirmed (${unconfirmed.join(", ")})`);
      finish("FAIL");
    }
  }
  const gaps = times.slice(1).map((t, i) => t - (times[i] ?? t));
  say(`${label}: ${times.length} starts`);
  for (const g of gaps) say(`${label}: gap ${g.toFixed(1)} s`);
  return gaps;
}

if (!installed) {
  const added = run([
    "git",
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/timer-accuracy-check.ts",
  ])
    .out.split("\n")
    .at(-1);
  const baseRev = flag("--base") ?? run(["git", "rev-parse", `${added || "HEAD"}^`]).out;
  say(`base commit ${baseRev}`);
  const tree = join(out, "base-tree");
  const made = run(["git", "worktree", "add", "--detach", tree, baseRev]);
  check(made.code === 0, "the base commit is checked out");
  if (made.code === 0) {
    try {
      symlinkSync(join(here, "node_modules"), join(tree, "node_modules"));
      const baseLines = installIn("base", ["bun", join(tree, "src", "cli", "main.ts")]);
      const gaps = await measure("base", baseLines);
      check(gaps.length >= 4, "base: at least 4 gaps (diagnostic only, no timing threshold)");
    } finally {
      run(["git", "worktree", "remove", "--force", tree]);
    }
  }
}

const headLines = installIn(
  "head",
  installed ? ["devd"] : ["bun", join(here, "src", "cli", "main.ts")],
);
check(headLines.includes("AccuracySec=1s"), "head: the Timer section holds AccuracySec=1s");
const headGaps = await measure("head", headLines);
check(headGaps.length >= 4, "head: at least 4 gaps");
check(
  headGaps.every((g) => g < LIMIT),
  `head: every gap is less than ${LIMIT} s`,
);
finish(failures === 0 ? "PASS" : "FAIL");
