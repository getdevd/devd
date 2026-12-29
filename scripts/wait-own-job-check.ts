// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * A real run of a wait for a time while the session's own background job runs. Each run uses a
 * scratch devd home, a real tmux session and a stand-in `claude` that calls no model. The stand-in
 * starts a job in a process group of its own, which writes a result file after JOB_S seconds, and
 * then states a wait on a time after the end of the job. `devd tick` runs until the job has
 * written its result or the run times out.
 *   bun scripts/wait-own-job-check.ts --out <dir> [--base REV]   this tree, then the base commit
 *   bun scripts/wait-own-job-check.ts --installed --out <dir>    the `devd` on PATH, no base run
 * --base REV: the base commit (default: the merge base of HEAD and origin/main). Its run must stop
 * the session and leave no result.
 * Last line: RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit 0, 1, 2.
 */
import { Database } from "bun:sqlite";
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

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const installed = argv.includes("--installed");
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/wait-own-job-check.ts [--installed] [--base REV] --out <dir>");
  process.exit(2);
}
const out = resolve(outArg);
const here = resolve(import.meta.dir, "..");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const JOB_S = 20;
const WAIT_S = 600;
const RUN_LIMIT_MS = 75_000;
const SYSTEM_PATH = "/usr/bin:/bin";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const lines: string[] = [];
const say = (l: string) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${l}`;
  lines.push(line);
  console.log(line);
};
const cleanups: (() => void)[] = [];
const cleanUp = (): void => {
  for (const c of cleanups.splice(0).reverse()) {
    try {
      c();
    } catch {
      // a clean-up that fails leaves a scratch folder, not a wrong result
    }
  }
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(sig, () => {
    cleanUp();
    process.exit(2);
  });
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  lines.push(`RESULT: ${result}`);
  console.log(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  cleanUp();
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failures = 0;
const read = (ok: boolean, what: string): boolean => {
  say(`${ok ? "ok    " : "FAILED"} ${what}`);
  if (!ok) failures++;
  return ok;
};

type Out = { status: number; stdout: string; stderr: string };
const sh = (
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
): Out => {
  const r = spawnSync("timeout", ["-k", "5", String(o.seconds ?? 60), cmd, ...args], {
    cwd: o.cwd ?? here,
    env:
      o.env ??
      Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DEVD_"))),
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
  };
};
const must = (r: Out, what: string): string => {
  if (r.status !== 0) throw new Error(`${what} failed (${r.status}): ${r.stderr || r.stdout}`);
  return r.stdout;
};
const git = (cwd: string, ...args: string[]) =>
  must(
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd }),
    `git ${args[0]}`,
  );

const CARD = "WOJ-1";
const CARD_TEXT =
  "## Goal\n\nx\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n\n## Files\n\nsrc/a/x.ts\n";

/** The stand-in `claude`: it answers the start-up checks, then runs the job and states the wait. */
const STAND_IN = `#!/bin/sh
case "$1" in
  --version | -v) echo "2.0.0 (stand-in)"; exit 0 ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0 ;;
  login) exit 0 ;;
esac
home=$(dirname "$(dirname "$0")")
echo ready
printf '────────────────────────────────────────\\n❯ \\n────────────────────────────────────────\\n'
# The job: a process group of its own, as the Bash tool of the real CLI makes it.
setsid sh -c 'sleep ${JOB_S}; date +%s >"'"$home"'/job-result"' >/dev/null 2>&1 &
# The wait: a time after the end of the job. A short pause lets the launch finish first.
sleep 6
devd waiting "the background job" --until "time:$(( $(date +%s) + ${WAIT_S} ))" >"$home/waiting.out" 2>&1
while :; do sleep 1; done
`;

type Cli = { devd: string };
type World = { dh: string; home: string; bin: string; repo: string; env: Record<string, string> };

function seedWorld(root: string, cli: Cli): World {
  const home = join(root, "home");
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), STAND_IN);
  chmodSync(join(bin, "claude"), 0o755);
  for (const t of ["gitleaks", "shellcheck", "gh"]) {
    writeFileSync(join(bin, t), "#!/bin/sh\necho 1.0.0\n");
    chmodSync(join(bin, t), 0o755);
  }
  symlinkSync(cli.devd, join(bin, "devd"));
  const origin = join(root, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  const repo = join(root, "repo");
  git(root, "clone", "-q", origin, repo);
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(join(repo, "f"), "x");
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "r.xml",
      default_branch: "main",
    }),
  );
  git(repo, "checkout", "-q", "-B", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "push", "-q", "origin", "main");
  const tracker = join(root, "tracker.json");
  writeFileSync(
    tracker,
    JSON.stringify({
      states: [
        { id: "s1", name: "Todo", type: "unstarted" },
        { id: "s2", name: "In Progress", type: "started" },
        { id: "s3", name: "In Review", type: "started" },
        { id: "s4", name: "Done", type: "completed" },
      ],
      projects: [{ id: "pp", name: "p1" }],
      cards: [{ id: CARD, title: "Card", project: "p1", state: "Todo", description: CARD_TEXT }],
    }),
  );
  writeFileSync(
    join(dh, "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      reviewers: { default: [{ tool: "claude" }] },
      connections: {
        c: {
          kind: "file",
          file: tracker,
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
            backlog: "Backlog",
          },
        },
      },
      projects: { p1: { repo, connection: "c", teams: ["WOJ"], owns: { projects: ["pp"] } } },
      tick: { auto_spawn: false, start_without_tl: true },
      disk: { warning_free_gib: 2, critical_free_gib: 1 },
      maxEngineers: 1,
    }),
  );
  const env: Record<string, string> = {
    HOME: home,
    DEVD_HOME: dh,
    PATH: `${bin}:${SYSTEM_PATH}`,
    TZ: "UTC",
    LANG: "C.UTF-8",
    USER: process.env.USER ?? "u",
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`,
    DEVD_ALLOW_SOURCE_MIGRATION: "1",
  };
  return { dh, home, bin, repo, env };
}

const devd = (w: World, args: string[], seconds = 90): Out =>
  sh(join(w.bin, "devd"), args, { cwd: w.repo, env: w.env, seconds });

function rows<T>(w: World, sql: string): T[] {
  const file = join(w.dh, "devd.db");
  if (!existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 10000");
    return db.query<T, []>(sql).all();
  } catch {
    return [];
  } finally {
    db.close();
  }
}

type Sess = { session_id: string; status: string; wait_reason: string | null };
const session = (w: World): Sess | undefined =>
  rows<Sess>(
    w,
    "SELECT session_id, status, wait_reason FROM sessions WHERE role = 'engineer' ORDER BY started_at LIMIT 1",
  )[0];
const eventCount = (w: World, kind: string): number =>
  rows<{ n: number }>(w, `SELECT COUNT(*) AS n FROM events WHERE kind = '${kind}'`)[0]?.n ?? 0;
const tmux = (w: World, sid: string, ...args: string[]): Out =>
  sh("tmux", ["-L", `devd-${sid}`, ...args], {
    env: { PATH: SYSTEM_PATH, HOME: w.home },
    seconds: 20,
  });
const panePid = (w: World, sid: string): string =>
  tmux(w, sid, "display-message", "-p", "-t", `devd-${sid}`, "#{pane_pid}").stdout;

type Facts = {
  ran: boolean;
  result: boolean;
  sameProcess: boolean;
  waitGone: boolean;
  kept: number;
  stopped: boolean;
};

/** One run: the Engineer starts, states the wait, and `devd tick` runs until the job writes its result. */
async function run(name: string, cli: Cli): Promise<Facts> {
  const root = join(out, name);
  mkdirSync(root, { recursive: true });
  const w = seedWorld(root, cli);
  const none: Facts = {
    ran: false,
    result: false,
    sameProcess: false,
    waitGone: false,
    kept: 0,
    stopped: false,
  };
  must(
    sh(process.execPath, [
      "-e",
      `const { Store } = await import(${JSON.stringify(join(here, "src/core/store.ts"))});
       const { systemClock: clock } = await import(${JSON.stringify(join(here, "src/core/clock.ts"))});
       const { specPass } = await import(${JSON.stringify(join(here, "test/helpers/spec-pass.ts"))});
       const o = Store.open(${JSON.stringify(join(w.dh, "devd.db"))}, clock);
       if (!o.ok) throw new Error("store");
       const s = o.value;
       s.saveCardText({ card_id: "${CARD}", connection: "c", title: "Card", description: ${JSON.stringify(CARD_TEXT)}, saved_at: clock.now() });
       for (const k of ["${CARD}", "file-c_${CARD}"]) specPass(s, k, ${JSON.stringify(CARD_TEXT)}, "Card");
       s.close();`,
    ]),
    "seed",
  );
  const spawn = devd(w, [
    "spawn",
    "engineer",
    "--card",
    CARD,
    "--project",
    "p1",
    "--machine",
    "hq",
  ]);
  say(`${name}: devd spawn engineer: exit ${spawn.status}`);
  if (spawn.status !== 0) {
    say(`${name}: ${(spawn.stderr || spawn.stdout).slice(0, 300)}`);
    return none;
  }
  const first = session(w);
  if (first === undefined) return none;
  cleanups.push(() => {
    tmux(w, first.session_id, "kill-server");
  });
  const launched = Date.now();
  const startPid = panePid(w, first.session_id);
  const end = Date.now() + RUN_LIMIT_MS;
  const resultFile = join(w.dh, "job-result");
  let ticks = 0;
  while (Date.now() < end && !existsSync(resultFile) && session(w)?.status === "running") {
    // A tick before the wait is stated does nothing; the loop runs it every few seconds.
    devd(w, ["tick"], 60);
    ticks++;
    await sleep(3000);
  }
  // The job is scheduled to end JOB_S seconds after the start: wait past that, so a job that
  // survived a stop has written its result before the result is read.
  const settle = launched + (JOB_S + 5) * 1000 - Date.now();
  if (settle > 0) await sleep(settle);
  // Two more passes after the end of the job, so a clearing pass has run.
  for (let i = 0; i < 2; i++) {
    devd(w, ["tick"], 60);
    await sleep(1000);
  }
  say(`${name}: ${ticks} tick runs before the job ended`);
  const last = session(w);
  const facts: Facts = {
    ran: true,
    result: existsSync(resultFile),
    sameProcess:
      last?.status === "running" && panePid(w, first.session_id) === startPid && startPid !== "",
    waitGone: last !== undefined && last.wait_reason === null,
    kept: eventCount(w, "tick.wait-kept"),
    stopped: eventCount(w, "tick.wait-stop") > 0 || last?.status !== "running",
  };
  say(`${name}: ${JSON.stringify(facts)}`);
  if (existsSync(join(w.dh, "waiting.out")))
    say(
      `${name}: devd waiting said: ${readFileSync(join(w.dh, "waiting.out"), "utf8").trim().slice(0, 200)}`,
    );
  return facts;
}

function build(to: string, rev?: string): Cli {
  if (installed) {
    const found = Bun.which("devd");
    if (found === null) {
      say("no devd on the search path");
      return finish("CANNOT JUDGE");
    }
    say(`the installed devd: ${found}`);
    return { devd: found };
  }
  mkdirSync(to, { recursive: true });
  let tree = here;
  if (rev !== undefined) {
    tree = join(to, "src");
    must(
      sh("git", ["worktree", "add", "--detach", tree, rev], { cwd: here }),
      `checkout of ${rev}`,
    );
    symlinkSync(join(here, "node_modules"), join(tree, "node_modules"));
    cleanups.push(() => sh("git", ["worktree", "remove", "--force", tree], { cwd: here }));
  }
  const binary = join(to, "devd");
  const r = sh(process.execPath, ["build", "--compile", "src/cli/main.ts", "--outfile", binary], {
    cwd: tree,
    seconds: 600,
  });
  if (r.status !== 0) {
    say(`cannot build the CLI${rev ? ` at ${rev}` : ""}: ${r.stderr.slice(0, 300)}`);
    return finish("CANNOT JUDGE");
  }
  return { devd: binary };
}

const started = Date.now();
try {
  const cli = build(join(out, "build-tree"));
  const tree = await run("tree", cli);
  read(tree.ran, "tree: the Engineer started");
  read(tree.result, "tree: the job wrote its result");
  read(tree.sameProcess, "tree: the session has the same process as at the start");
  read(tree.waitGone, "tree: the stated wait is gone");
  read(tree.kept === 1, `tree: one tick.wait-kept event is stored (${tree.kept})`);
  read(!tree.stopped, "tree: no stop of the session for the wait");
  if (!installed) {
    const rev = flag("--base") ?? git(here, "merge-base", "HEAD", "origin/main");
    say(`base commit: ${rev}`);
    const base = await run("base", build(join(out, "build-base"), rev));
    read(base.ran, "base: the Engineer started");
    read(base.stopped, "base: the session was stopped for the wait");
    read(!base.result, "base: the job wrote no result");
  }
  read(
    Date.now() - started < 180_000,
    `the run took ${Math.round((Date.now() - started) / 1000)} s`,
  );
} catch (e) {
  say(`the run failed: ${e instanceof Error ? e.message : String(e)}`);
  finish("FAIL");
}
finish(failures === 0 ? "PASS" : "FAIL");
