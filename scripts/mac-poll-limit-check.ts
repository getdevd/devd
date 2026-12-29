// Real run of the macOS agents: a hung poll or check run ends after the limit.
//
// usage: bun scripts/mac-poll-limit-check.ts --out DIR [--installed] [--base REV]
//
// In a scratch home, with a stub `launchctl` on the path and the platform forced to macOS, the
// built devd runs `devd poll --install`. The script reads the program arguments of each written
// plist; both must hold the limit of 180. It then runs the arguments of each agent with the real
// `/bin/sh`, a stand-in for devd and a limit of 2 seconds. It measures with the monotonic clock:
//   - a hanging stand-in that ignores TERM gets TERM at 2 to 3 s, lives 10 to 11 s more, and is
//     then ended by KILL; the shell exits non-zero;
//   - a stand-in that ends at once gives its own exit code (0 and 7) before the limit;
//   - the stand-in reads a value of the env file;
//   - a TERM to the shell ends the stand-in;
//   - after each case no process of the shell is left, `sleep` included.
// On the base commit (--base, default: the parent of the commit that added this script) the
// hanging stand-in must still run after the same time.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It writes only in its scratch folder. No model and no real `launchctl` run.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git, the built devd and the shell itself.
import { spawn, spawnSync } from "node:child_process";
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
const out = flag("--out");
if (out === undefined) {
  console.error("usage: bun scripts/mac-poll-limit-check.ts --out DIR [--installed] [--base REV]");
  process.exit(2);
}
const installed = argv.includes("--installed");
const outDir: string = resolve(out);
mkdirSync(outDir, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(outDir, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
/** The environment of a child: the session and tool variables of the caller never reach the run. */
const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(e[0]),
    ),
  );
/** Monotonic seconds; the clock is shared by every process of the machine. */
const mono = (): number => Number(process.hrtime.bigint()) / 1e9;
const pause = (ms: number): Promise<void> => systemClock.sleep(ms);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const fixed = (n: number): string => n.toFixed(2);

const sh = (cmd: string[], o: { cwd?: string; env?: Record<string, string>; seconds?: number }) => {
  const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd: o.cwd ?? here,
    env: { ...cleanEnv(), ...o.env },
    encoding: "utf8",
    timeout: (o.seconds ?? 120) * 1000,
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const git = (cwd: string, ...args: string[]): string => {
  const r = sh(["git", "-C", cwd, ...args], {});
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

/** Builds the CLI of this tree, or of the commit `base`, into `dir/bin`. */
function build(dir: string, base: string | undefined): string {
  const bin = join(dir, "devd-bin");
  mkdirSync(bin, { recursive: true });
  let src = here;
  if (base !== undefined) {
    src = join(dir, "base-src");
    git(here, "worktree", "add", "--detach", src, base);
    symlinkSync(join(here, "node_modules"), join(src, "node_modules"));
  }
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    cwd: src,
    seconds: 300,
  });
  if (base !== undefined) git(here, "worktree", "remove", "--force", src);
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
  return bin;
}

/** Tells whether the release tag of the installed `devd` holds the head commit of this checkout. */
function installedHeld(): { version: string; commit: string; held: boolean } {
  const shown = sh(["devd", "--version"], { seconds: 60 });
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = sh(["git", "-C", here, "rev-parse", "HEAD"], {}).out;
  if (version === "" || commit === "") return { version, commit, held: false };
  const tag = `refs/tags/v${version}`;
  const held = sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, tag], {}).code === 0;
  return { version, commit, held };
}

const STANDIN = `import { appendFileSync } from "node:fs";
const out = process.env.STANDIN_OUT ?? "";
const note = (what: string) => appendFileSync(out, what + "\\n");
note("start " + process.pid);
appendFileSync(out, "value " + (process.env.STANDIN_VALUE ?? "(unset)") + "\\n");
const mode = process.env.STANDIN_MODE ?? "";
if (mode === "exit0") process.exit(0);
if (mode === "exit7") process.exit(7);
process.on("SIGTERM", () => {
  note("term");
  // Tell the check at once, so that it dates the TERM with its own monotonic clock.
  void Bun.connect({
    hostname: "127.0.0.1",
    port: Number(process.env.STANDIN_PORT),
    socket: { open: (c) => { c.end("t"); }, data: () => {} },
  });
  if (mode === "wait") process.exit(143);
});
setInterval(() => {}, 1000);
`;

type Case = {
  name: string;
  /** The result of one run of the arguments with the real shell. */
  startedAt: number;
  exit: number | null;
  exitAt: number;
  standin: { pid: number; termAt: number | null; value: string };
  /** The monotonic times: the TERM arrived, the last time the stand-in was seen alive. */
  termMono: number | null;
  lastAliveAt: number | null;
  deadAt: number | null;
  leftovers: number[];
};

type Scratch = { dir: string; bin: string; standin: string };

/** The scratch tools: the stand-in, and a `sleep` that records its pid before it runs. */
function tools(dir: string): Scratch {
  const bin = join(dir, "tools");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "standin.ts"), STANDIN);
  const standin = join(bin, "standin");
  writeFileSync(
    standin,
    `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "standin.ts")}" "$@"\n`,
  );
  chmodSync(standin, 0o755);
  const real = sh(["sh", "-c", "command -v sleep"], {}).out;
  writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho $$ >> "$SLEEPS_LOG"\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "sleep"), 0o755);
  return { dir, bin, standin };
}

/** Reads what the stand-in wrote: its pid, its TERM time and the env-file value it saw. */
function readStandin(file: string): Case["standin"] {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n");
  const pid = Number(lines.find((l) => l.startsWith("start "))?.split(" ")[1] ?? 0);
  const term = lines.find((l) => l === "term");
  const value = lines.find((l) => l.startsWith("value "))?.slice(6) ?? "(none)";
  return { pid, termAt: term === undefined ? null : 0, value };
}

type How = "run" | "term-shell" | "base-hang";

/** The stand-in files and the live shell of one case. */
type Live = { record: string; sleeps: string };
/** What the watch saw: when the TERM arrived and when the stand-in was last seen alive or dead. */
type Marks = { term: number | null; lastAlive: number | null; dead: number | null };

/** Waits for the shell to end or for the cap, and notes when the stand-in lives and dies. */
async function watch(
  child: ReturnType<typeof spawn>,
  live: Live,
  how: How,
  startedAt: number,
  hasExited: () => boolean,
  marks: Marks,
): Promise<void> {
  let sent = false;
  const cap = startedAt + (how === "base-hang" ? BASE_WATCH_S : 20);
  while (!hasExited() && mono() < cap) {
    const s = readStandin(live.record);
    if (s.pid > 0 && marks.dead === null) {
      const at = mono();
      if (alive(s.pid)) marks.lastAlive = at;
      else marks.dead = at;
    }
    if (how === "term-shell" && !sent && s.pid > 0 && mono() - startedAt > 0.7) {
      sent = true;
      child.kill("SIGTERM");
    }
    await pause(marks.term === null ? 5 : 1);
  }
}

const killQuietly = (pid: number): void => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The process has already ended.
  }
};

/** Runs `/bin/sh -c LOADER ...` with the given arguments and measures the stand-in. */
async function runCase(
  t: Scratch,
  name: string,
  shellArgs: string[],
  envFile: string,
  mode: string,
  value: string,
  how: How,
): Promise<Case> {
  const caseDir = join(t.dir, name);
  mkdirSync(caseDir, { recursive: true });
  const live: Live = { record: join(caseDir, "standin.log"), sleeps: join(caseDir, "sleeps.log") };
  writeFileSync(
    envFile,
    `STANDIN_MODE=${mode}\nSTANDIN_OUT=${live.record}\nSTANDIN_VALUE="${value}"\nlimit=1\npid=1\ncode=9\nnot a line\n`,
  );
  const marks: Marks = { term: null, lastAlive: null, dead: null };
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: () => {
        marks.term ??= mono();
      },
    },
  });
  const startedAt = mono();
  const child = spawn("/bin/sh", shellArgs, {
    env: {
      ...cleanEnv(),
      PATH: `${t.bin}:${process.env.PATH ?? ""}`,
      SLEEPS_LOG: live.sleeps,
      STANDIN_PORT: String(listener.port),
    },
    stdio: "ignore",
  });
  let exit: number | null = null;
  let exitAt = 0;
  const exited = new Promise<void>((r) =>
    child.on("exit", (code, signal) => {
      exit = code ?? (signal === null ? 1 : 128);
      exitAt = mono();
      r();
    }),
  );
  await watch(child, live, how, startedAt, () => exit !== null, marks);
  const stillRunning = exit === null;
  const seen = readStandin(live.record);
  if (stillRunning) {
    // The base run: the stand-in still runs after the limit. End the run now.
    child.kill("SIGKILL");
    if (seen.pid > 0) killQuietly(seen.pid);
    await exited;
  }
  // The shell has ended, so the stand-in is dead: date the first sight if the watch missed it.
  if (marks.dead === null && seen.pid > 0 && !alive(seen.pid)) marks.dead = mono();
  await pause(50);
  listener.stop(true);
  await pause(300);
  const sleepPids = existsSync(live.sleeps)
    ? readFileSync(live.sleeps, "utf8").split("\n").filter(Boolean).map(Number)
    : [];
  const leftovers = [child.pid ?? 0, seen.pid, ...sleepPids].filter((p) => p > 0 && alive(p));
  for (const p of leftovers) killQuietly(p);
  return {
    name,
    startedAt,
    exit: stillRunning ? null : exit,
    exitAt,
    standin: readStandin(live.record),
    termMono: marks.term,
    lastAliveAt: marks.lastAlive,
    deadAt: stillRunning ? null : marks.dead,
    leftovers,
  };
}

/** The program arguments of a plist, unescaped. */
function programArguments(plist: string): string[] {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? "";
  return [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) =>
    (m[1] ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"),
  );
}

const LIMIT_S = 2;
const GRACE_S = 10;
/** The slack of the live sight: the watch reads every 1 ms once the TERM has come. */
const SEE_S = 0.1;
/** The base run is watched for the limit, the grace and one second more. */
const BASE_WATCH_S = LIMIT_S + GRACE_S + 1;

/** What one agent's run needs: the plist's shell, its env file, and how to build the shell arguments. */
type Agent = {
  name: string;
  t: Scratch;
  envFile: string;
  value: string;
  shellArgs: () => string[];
};

async function hangChecks(a: Agent): Promise<void> {
  const hang = await runCase(
    a.t,
    `${a.name}-hang`,
    a.shellArgs(),
    a.envFile,
    "hang",
    a.value,
    "run",
  );
  // The TERM is dated by the monotonic clock of this script when it arrives, a little after it is
  // sent. The grace is the last time the stand-in was seen alive, minus the TERM: it proves the
  // stand-in lived that long. The first time it was seen dead gives the upper bound.
  const term = hang.termMono === null ? null : hang.termMono - hang.startedAt;
  const lived =
    hang.termMono === null || hang.lastAliveAt === null ? null : hang.lastAliveAt - hang.termMono;
  const grace = hang.termMono === null || hang.deadAt === null ? null : hang.deadAt - hang.termMono;
  say(
    `${a.name} hang: TERM ${term === null ? "never" : fixed(term)} s after shell start; last seen alive ${lived === null ? "never" : fixed(lived)} s after TERM; first seen dead ${grace === null ? "never" : fixed(grace)} s after TERM; shell exit ${hang.exit}`,
  );
  check(term !== null && term >= LIMIT_S, `${a.name}: no TERM before 2 s after shell start`);
  check(term !== null && term <= LIMIT_S + 1, `${a.name}: TERM between 2 and 3 s`);
  check(
    lived !== null && lived >= GRACE_S - SEE_S,
    `${a.name}: the stand-in is seen alive until within ${SEE_S} s of 10 s after TERM`,
  );
  check(
    grace !== null && grace >= GRACE_S && grace <= GRACE_S + 1,
    `${a.name}: the first sight of the dead stand-in is 10 to 11 s after TERM (KILL)`,
  );
  check(
    hang.exit !== null && hang.exit !== 0,
    `${a.name}: the shell exits non-zero (${hang.exit})`,
  );
  check(hang.leftovers.length === 0, `${a.name}: no process of the shell is left (hang)`);
  check(hang.standin.value === a.value, `${a.name}: the stand-in read the env-file value`);
}

async function quickChecks(a: Agent): Promise<void> {
  for (const code of [0, 7]) {
    const mode = `exit${code}`;
    const c = await runCase(
      a.t,
      `${a.name}-${mode}`,
      a.shellArgs(),
      a.envFile,
      mode,
      a.value,
      "run",
    );
    const took = c.exitAt - c.startedAt;
    say(`${a.name} exit ${code}: shell exit ${c.exit} after ${fixed(took)} s`);
    check(
      c.exit === code && took < LIMIT_S,
      `${a.name}: a stand-in that ends gives its own exit code ${code} before the limit`,
    );
    check(c.leftovers.length === 0, `${a.name}: no process of the shell is left (exit ${code})`);
  }
  const stop = await runCase(
    a.t,
    `${a.name}-term`,
    a.shellArgs(),
    a.envFile,
    "wait",
    a.value,
    "term-shell",
  );
  say(
    `${a.name} TERM to the shell: stand-in got TERM ${stop.standin.termAt !== null}; shell exit ${stop.exit}`,
  );
  check(
    stop.standin.termAt !== null && stop.exit !== null,
    `${a.name}: a TERM to the shell ends the stand-in`,
  );
  check(stop.leftovers.length === 0, `${a.name}: no process of the shell is left (TERM)`);
}

async function baseChecks(a: Agent): Promise<void> {
  const c = await runCase(
    a.t,
    `${a.name}-hang`,
    a.shellArgs(),
    a.envFile,
    "hang",
    a.value,
    "base-hang",
  );
  say(
    `${a.name} hang: still running ${BASE_WATCH_S} s after start: ${c.exit === null}; TERM seen: ${c.standin.termAt !== null}`,
  );
  check(
    c.exit === null && c.standin.termAt === null,
    `${a.name}: on the base the hanging stand-in still runs after the limit time`,
  );
}

/** Reads one plist and runs the cases of its agent. `expectLimit`: false is the base run. */
async function agentChecks(
  t: Scratch,
  file: string,
  name: string,
  expectLimit: boolean,
): Promise<void> {
  if (!existsSync(file)) {
    check(false, `${name}: the plist is written`);
    return;
  }
  const args = programArguments(readFileSync(file, "utf8"));
  const at = args.indexOf("devd-agent");
  const envFile = args[at + 1] ?? "";
  const limit = args[at + 2] ?? "";
  const hasLimit = /^\d+$/.test(limit);
  say(`${name}: program arguments after devd-agent: ${args.slice(at + 1).join(" ")}`);
  check(hasLimit === expectLimit, `${name}: the plist ${expectLimit ? "holds" : "has no"} limit`);
  if (expectLimit) check(limit === "180", `${name}: the limit in the plist is 180 (${limit})`);
  if (envFile === "" || at < 0) return;
  const rest = args.slice(at + (hasLimit ? 4 : 3));
  // The run swaps the limit for 2 s and the devd path for the stand-in. The env file stays at
  // the path of the plist, inside the scratch home.
  const shellArgs = (): string[] => [
    "-c",
    args[at - 1] ?? "",
    "devd-agent",
    envFile,
    ...(hasLimit ? [String(LIMIT_S)] : []),
    t.standin,
    ...rest,
  ];
  const agent: Agent = {
    name,
    t,
    envFile,
    value: `v-${Math.floor(mono() * 1000)} with space`,
    shellArgs,
  };
  if (!expectLimit) {
    await baseChecks(agent);
    return;
  }
  await hangChecks(agent);
  await quickChecks(agent);
}

/** One phase: install, read both plists, run the cases. */
async function phase(tag: string, base: string | undefined, expectLimit: boolean): Promise<void> {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const t = tools(dir);
  const scratchHome = join(dir, "home");
  const stub = join(dir, "stub");
  mkdirSync(join(scratchHome, ".devd"), { recursive: true });
  mkdirSync(stub, { recursive: true });
  // The stub `launchctl` ends 0 and does nothing: no agent is loaded on this machine.
  writeFileSync(join(stub, "launchctl"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(stub, "launchctl"), 0o755);
  const env = {
    HOME: scratchHome,
    DEVD_HOME: join(scratchHome, ".devd"),
    DEVD_TIMER_PLATFORM: "darwin",
    PATH: `${stub}:${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
  };
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  const install = sh(["devd", "poll", "--install"], { env, cwd: dir, seconds: 60 });
  say(`devd poll --install: exit ${install.code}`);
  check(install.code === 0, "devd poll --install exits 0");
  const agents = join(scratchHome, "Library", "LaunchAgents");
  await agentChecks(t, join(agents, "devd.poll.plist"), "poll", expectLimit);
  await agentChecks(t, join(agents, "devd.tick-check.plist"), "check", expectLimit);
}

if (installed) {
  const held = installedHeld();
  say(
    `installed version: ${held.version || "(unreadable)"}; head commit ${held.commit || "(unreadable)"}`,
  );
  if (!held.held) {
    say("the release of the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
  await phase("installed", undefined, true);
} else {
  await phase("this", undefined, true);
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/mac-poll-limit-check.ts",
  )
    .split("\n")
    .at(-1);
  const baseRev = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  await phase("base", baseRev, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
