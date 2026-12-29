// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Real run of the placement with a worker that lost its Claude login.
 *
 * usage: bun scripts/logged-out-worker-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch devd home with two workers (w1 and w2), a scratch repo, a file tracker and one
 * Todo card with a stored spec PASS. A stand-in `ssh` runs each remote command in a scratch home
 * of that worker. The stand-in `claude` of w1 says "logged out"; the one of w2 is logged in. No
 * model is called. `devd poll` (which runs the tick) repeats until an Engineer session exists
 * for the card. The first start must be refused on w1 and the next one must run on w2, and the
 * store must hold no `tick.launch-stop` event.
 * The same steps with the devd of the base commit (--base, default: the parent of the commit that
 * added this script, else HEAD) must store `tick.launch-stop` and no Engineer.
 *
 * --installed: the head steps with the installed `devd` only, no base run. It ends with
 * RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
 * this checkout. It reads and writes only its scratch folder.
 *
 * The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error(
    "usage: bun scripts/logged-out-worker-check.ts --out DIR [--installed] [--base REV]",
  );
  process.exit(2);
}
const out = resolve(outArg);
const installed = argv.includes("--installed");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const SYSTEM_PATH = "/usr/bin:/bin";
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const sessions: { id: string }[] = [];
const userEnv = () => ({
  PATH: SYSTEM_PATH,
  XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? 1000}`,
});
/** Whether the unit of a session is running, read from the user manager of the host. */
const unitActive = (id: string): boolean =>
  spawnSync("systemctl", ["--user", "is-active", `devd-session-${id}`], {
    env: userEnv(),
    timeout: 15_000,
  }).status === 0;
/** True only when the manager says the unit is inactive or failed; a timeout or odd answer is not proof. */
const unitStopped = (id: string): boolean => {
  const r = spawnSync("systemctl", ["--user", "is-active", `devd-session-${id}`], {
    env: userEnv(),
    timeout: 15_000,
    encoding: "utf8",
  });
  return r.error === undefined && ["inactive", "failed"].includes(String(r.stdout).trim());
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  // The cleanup runs before the verdict, each call bounded; a session that stays up fails the run.
  const env = userEnv();
  let left = 0;
  for (const s of sessions) {
    spawnSync("systemctl", ["--user", "stop", `devd-session-${s.id}`], { env, timeout: 15_000 });
    spawnSync("tmux", ["-L", `devd-${s.id}`, "kill-server"], { env, timeout: 15_000 });
    if (!unitStopped(s.id)) left += 1;
  }
  if (left > 0) say(`FAIL the cleanup could not show ${left} session(s) stopped`);
  const verdict = result === "PASS" && left > 0 ? "FAIL" : result;
  say(`RESULT: ${verdict}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(verdict === "PASS" ? 0 : verdict === "FAIL" ? 1 : 2);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** One deadline for the whole run: 9 minutes. */
const DEADLINE = Date.now() + 540_000;

type Out = { status: number; stdout: string; stderr: string };
const sh = (
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
): Out => {
  const left = Math.floor((DEADLINE - Date.now()) / 1000) - 10;
  if (left < 1) {
    say("the run passed its deadline");
    return finish("FAIL");
  }
  const r = spawnSync(
    "timeout",
    ["-k", "10", String(Math.min(o.seconds ?? 120, left)), cmd, ...args],
    {
      cwd: o.cwd ?? here,
      env:
        o.env ??
        Object.fromEntries(
          Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)),
        ),
      encoding: "utf8",
      killSignal: "SIGKILL",
    },
  );
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
  };
};
const must = (r: Out, what: string): string => {
  if (r.status !== 0) {
    say(`${what} failed (${r.status}): ${(r.stderr || r.stdout).slice(0, 300)}`);
    return finish("FAIL");
  }
  return r.stdout;
};
/** Git with no global or system config: no signing and no hooks of the caller. */
const git = (cwd: string, ...args: string[]): string =>
  must(
    sh(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
      {
        cwd,
        env: {
          PATH: process.env.PATH ?? SYSTEM_PATH,
          HOME: out,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    ),
    `git ${args[0]}`,
  );

const CARD = "LOW-1";
const CARD_TEXT =
  "## Goal\n\nx\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n\n## Files\n\nsrc/a/x.ts\n";
const WORKERS = ["w1", "w2"] as const;

/** The seed of the store, written by the Store of this tree: the card text and a spec PASS. */
const SEED = `import { join } from "node:path";
const [tree, db] = process.argv.slice(2);
const { Store } = await import(join(tree, "src/core/store.ts"));
const { systemClock: clock } = await import(join(tree, "src/core/clock.ts"));
const { specPass } = await import(join(tree, "test/helpers/spec-pass.ts"));
const o = Store.open(db, clock);
if (!o.ok) throw new Error("store");
const s = o.value;
const title = "Card ${CARD}";
s.saveCardText({ card_id: "${CARD}", connection: "c", title, description: ${JSON.stringify(CARD_TEXT)}, saved_at: clock.now() });
for (const k of ["${CARD}", "file-c_${CARD}"]) specPass(s, k, ${JSON.stringify(CARD_TEXT)}, title);
// The hourly login check ran just now: the login ends after it, so only a start can find out.
s.appendEvent("login.check", { results: {} });
s.close();
`;

/** `claude` of a worker that is logged out: `claude auth status` exits 1, the rest is the shim. */
const LOGGED_OUT_CLAUDE = `#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
if [ "$1" = auth ]; then
  echo '{"loggedIn":false}'
  exit 1
fi
exec "$here/claude.shim" "$@"
`;

/**
 * The stand-in `ssh`: the target is the `user@host` argument and the command is the one after
 * `--`. The host names the scratch home of a worker, where the command runs. Each call is
 * logged: the host and the command.
 */
const sshStandIn = (root: string): string => `#!/bin/sh
target=
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -i | -p | -o) shift 2 ;;
    *@*) target=$1; shift ;;
    *) shift ;;
  esac
done
host=\${target#*@}
w="${root}/$host"
printf '%s\\t%s\\n' "$host" "$1" >>"${root}/ssh.log"
HOME="$w/home" DEVD_HOME="$w/home/.devd" PATH="$w/home/.devd/bin:${SYSTEM_PATH}" \\
  TZ=UTC LANG=C.UTF-8 USER="$USER" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \\
  DEVD_GROOM_PLATFORM=darwin DEVD_ALLOW_SOURCE_MIGRATION=1 exec sh -c "$1"
`;

/**
 * `systemctl` for the scratch homes. The user manager of the host is shared, so `list-units` also
 * names the session units that were there before the run (the sessions of other work): they are
 * left out of the list, as no session of the scratch homes. Every other call goes through.
 */
const SKIP_UNITS = join(out, "skip-units");
const systemctlStandIn = (skip: string): string => `#!/bin/sh
shown=$(/usr/bin/systemctl "$@")
status=$?
case " $* " in
  *" list-units "*) printf '%s\\n' "$shown" | grep -v -F -f "${skip}" ;;
  *) printf '%s\\n' "$shown" ;;
esac
exit $status
`;

type World = {
  root: string;
  dh: string;
  home: string;
  bin: string;
  repo: string;
  env: Record<string, string>;
};

/** A devd home with its tool stand-ins: the stub tools, the shim `claude` and `devd`. */
function seedHome(home: string, devd: string, loggedIn: boolean): string {
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dh, "shim"), { recursive: true });
  mkdirSync(join(dh, "box", "slots"), { recursive: true });
  const shim = join(here, "test/fixtures/provider-shim/claude");
  if (loggedIn) {
    copyFileSync(shim, join(bin, "claude"));
  } else {
    copyFileSync(shim, join(bin, "claude.shim"));
    chmodSync(join(bin, "claude.shim"), 0o755);
    writeFileSync(join(bin, "claude"), LOGGED_OUT_CLAUDE);
  }
  chmodSync(join(bin, "claude"), 0o755);
  for (const t of ["gitleaks", "shellcheck", "gh"]) {
    writeFileSync(join(bin, t), "#!/bin/sh\necho 1.0.0\n");
    chmodSync(join(bin, t), 0o755);
  }
  symlinkSync(devd, join(bin, "devd"));
  writeFileSync(join(bin, "systemctl"), systemctlStandIn(SKIP_UNITS));
  chmodSync(join(bin, "systemctl"), 0o755);
  return dh;
}

const baseEnv = (home: string, bin: string): Record<string, string> => ({
  HOME: home,
  DEVD_HOME: join(home, ".devd"),
  PATH: `${bin}:${SYSTEM_PATH}`,
  TZ: "UTC",
  LANG: "C.UTF-8",
  USER: process.env.USER ?? "u",
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`,
  DEVD_GROOM_PLATFORM: "darwin",
  DEVD_ALLOW_SOURCE_MIGRATION: "1",
});

function seedWorld(root: string, devd: string): World {
  const home = join(root, "home");
  const dh = seedHome(home, devd, true);
  const bin = join(dh, "bin");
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
  // Each worker has its own home and its own clone of the repository.
  const key = join(root, "key");
  writeFileSync(key, "not a key\n");
  const machines: Record<string, unknown> = { hq: { slots: 2, engineers: false } };
  for (const w of WORKERS) {
    const wroot = join(root, `${w}.test`);
    const wdh = seedHome(join(wroot, "home"), devd, w === "w2");
    const clone = join(wroot, "repo");
    git(wroot, "clone", "-q", origin, clone);
    writeFileSync(
      join(wdh, "config.json"),
      JSON.stringify({
        claude_model: "claude-sonnet-5-5",
        engineer_slots: 20,
        // A file connection cannot be copied to a worker, so the project here names none.
        projects: { p1: { repo: clone } },
      }),
    );
    machines[w] = {
      slots: 1,
      ssh: { host: `${w}.test`, user: "u", key },
      repos: { p1: [clone] },
    };
  }
  writeFileSync(join(bin, "ssh"), sshStandIn(root));
  chmodSync(join(bin, "ssh"), 0o755);
  const tracker = join(root, "tracker.json");
  writeFileSync(
    tracker,
    JSON.stringify({
      states: [
        { id: "s0", name: "Backlog" },
        { id: "s1", name: "Todo" },
        { id: "s2", name: "In Progress" },
        { id: "s3", name: "In Review" },
        { id: "s4", name: "Done" },
      ],
      projects: [{ id: "pp", name: "p1" }],
      cards: [
        { id: CARD, title: `Card ${CARD}`, project: "p1", state: "Todo", description: CARD_TEXT },
      ],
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
      projects: { p1: { repo, connection: "c", teams: ["LOW"], owns: { projects: ["pp"] } } },
      machines,
      tick: { auto_spawn: true, start_without_tl: true, ready_floor: 5 },
      disk: { warning_free_gib: 2, critical_free_gib: 1 },
      maxEngineers: 2,
    }),
  );
  writeFileSync(join(root, "seed.ts"), SEED);
  must(sh(process.execPath, [join(root, "seed.ts"), here, join(dh, "devd.db")]), "seed");
  return { root, dh, home, bin, repo, env: baseEnv(home, bin) };
}

function queryDb<T>(file: string, sql: string): T[] {
  if (!existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 10000");
    return db.query<T, []>(sql).all();
  } catch (e) {
    if (String(e).includes("no such table")) return [];
    throw e;
  } finally {
    db.close();
  }
}
const query = <T>(w: World, sql: string): T[] => queryDb<T>(join(w.dh, "devd.db"), sql);

function build(dir: string, rev: string | undefined): { devd: string; tree: string } {
  mkdirSync(dir, { recursive: true });
  let tree = here;
  if (rev !== undefined) {
    tree = join(dir, "src");
    must(
      sh("git", ["worktree", "add", "--detach", tree, rev], { cwd: here }),
      `checkout of ${rev}`,
    );
    symlinkSync(join(here, "node_modules"), join(tree, "node_modules"));
  }
  const binary = join(dir, "devd");
  const r = sh(process.execPath, ["build", "--compile", "src/cli/main.ts", "--outfile", binary], {
    cwd: tree,
    seconds: 300,
  });
  if (rev !== undefined) sh("git", ["worktree", "remove", "--force", tree], { cwd: here });
  if (r.status !== 0) {
    say(`cannot build the CLI: ${r.stderr.slice(0, 300)}`);
    return finish("FAIL");
  }
  return { devd: binary, tree: rev === undefined ? here : tree };
}

type Facts = {
  started: boolean;
  machine: string;
  alive: boolean;
  stopped: boolean;
  flags: number;
  firstTry: string;
  tried: string[];
};

/** The workers that a remote start went to, in order, from the log of the stand-in `ssh`. */
function startsOf(w: World): string[] {
  const file = join(w.root, "ssh.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.includes("'worker' 'start'"))
    .map((l) => (l.split("\t")[0] ?? "").replace(".test", ""));
}

async function quietHost(): Promise<void> {
  const quiet = Date.now() + 120_000;
  while (loadavg()[0] > cpus().length && Date.now() < quiet) await sleep(5000);
}

/** Runs `devd poll` until an Engineer exists for the card or the tick stopped the project. */
async function phase(tag: string, cli: { devd: string; tree: string }): Promise<Facts> {
  say(`--- phase ${tag}`);
  const w = seedWorld(join(out, tag), cli.devd);
  const devd = join(w.bin, "devd");
  const engineers = () =>
    query<{ session_id: string; machine: string }>(
      w,
      `SELECT session_id, machine FROM sessions WHERE role = 'engineer' AND card_id LIKE '%${CARD}%'`,
    );
  const stops = () =>
    query<{ id: number }>(w, "SELECT id FROM events WHERE kind = 'tick.launch-stop'");
  // Placement skips a machine whose load is above its core count, so a busy host hides the
  // refusal that this run looks for. Wait for a quiet host before the polls start.
  await quietHost();
  const end = Math.min(Date.now() + 200_000, DEADLINE - 30_000);
  let polls = 0;
  while (Date.now() < end && engineers().length === 0 && stops().length === 0) {
    polls += 1;
    const r = sh(devd, ["poll"], { cwd: w.repo, env: w.env, seconds: 90 });
    say(`devd poll ${polls}: exit ${r.status}`);
    if (engineers().length === 0 && stops().length === 0) await sleep(3000);
  }
  await sleep(3000);
  const mine = engineers();
  for (const e of mine) {
    sessions.push({ id: e.session_id });
    // The session of a worker is in the store of that worker.
    for (const x of WORKERS)
      for (const r of queryDb<{ session_id: string }>(
        join(w.root, `${x}.test`, "home", ".devd", "devd.db"),
        "SELECT session_id FROM sessions",
      ))
        sessions.push({ id: r.session_id });
  }
  const tried = startsOf(w);
  const facts: Facts = {
    started: mine.length > 0,
    machine: mine[0]?.machine ?? "",
    alive: mine[0] !== undefined && unitActive(mine[0].session_id),
    stopped: stops().length > 0,
    flags: query<{ id: number }>(w, "SELECT id FROM events WHERE kind = 'login.flag'").length,
    firstTry: tried[0] ?? "",
    tried,
  };
  say(`${tag}: ${JSON.stringify(facts)}`);
  return facts;
}

function held(): { version: string; commit: string; held: boolean } {
  const shown = sh("devd", ["--version"], { seconds: 60 });
  const version = shown.status === 0 ? (shown.stdout.split(/\s+/)[0] ?? "") : "";
  const commit = sh("git", ["-C", here, "rev-parse", "HEAD"]).stdout;
  if (version === "" || commit === "") return { version, commit, held: false };
  const ok =
    sh("git", ["-C", here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`])
      .status === 0;
  return { version, commit, held: ok };
}

function judgeThis(f: Facts): void {
  check(f.firstTry === "w1", `the first start went to w1 (${f.tried.join(", ") || "none"})`);
  check(f.flags === 1, `the store holds one login flag (${f.flags})`);
  check(f.started && f.machine === "w2", `the card has an Engineer on w2 (${f.machine || "none"})`);
  check(f.alive, "the Engineer on w2 is running: its unit is active");
  check(!f.stopped, `the store holds no tick.launch-stop (${f.stopped ? "found" : "none"})`);
}

async function main(): Promise<void> {
  const units = sh("systemctl", [
    "--user",
    "list-units",
    "--all",
    "--plain",
    "--no-legend",
    "devd-session-*.service",
  ]);
  const names = units.stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/)[0] ?? "")
    .filter((n) => n !== "");
  writeFileSync(SKIP_UNITS, `${names.join("\n")}\n`);
  if (installed) {
    const h = held();
    say(
      `installed version: ${h.version || "(unreadable)"}; head commit ${h.commit || "(unreadable)"}`,
    );
    if (!h.held) {
      say("the release of the installed devd does not hold the head commit of this checkout");
      return finish("CANNOT JUDGE");
    }
    judgeThis(await phase("installed", { devd: Bun.which("devd") ?? "devd", tree: here }));
    return finish(failures === 0 ? "PASS" : "FAIL");
  }
  judgeThis(await phase("this", build(join(out, "this-cli"), undefined)));
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/logged-out-worker-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? (added ? git(here, "rev-parse", `${added}^`) : "HEAD");
  say(`base commit ${base}`);
  const f = await phase("base", build(join(out, "base-cli"), base));
  check(f.stopped, "base: the store holds tick.launch-stop");
  check(!f.started, "base: the card has no Engineer");
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
