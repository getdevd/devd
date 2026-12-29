// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * A real run of a wait on the session's own ship command. Each run uses a scratch devd home with a
 * file tracker, a scratch repository with a local remote, a real tmux session, a stand-in `claude`
 * that calls no model and a stand-in `gh`. The stand-in `claude` commits one file, waits for the
 * script to store a passed verify and review for that tree, starts `devd ship --follow` in the
 * background and states a wait on `command:ship`. The stand-in `gh` keeps the pull request open (a
 * check run stays pending) until the script has run 3 `devd tick` passes with the wait stated, then
 * lets the check pass and merges the pull request into the local remote.
 *   bun scripts/ship-wait-check.ts --out <dir> [--base REV]   this tree, then the base commit
 *   bun scripts/ship-wait-check.ts --installed --out <dir>    the `devd` on PATH, no base run
 * --base REV: the base commit (default: the merge base of HEAD and origin/main). Its run must stop
 * the session before the ship command stores an end.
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
  console.error("usage: bun scripts/ship-wait-check.ts [--installed] [--base REV] --out <dir>");
  process.exit(2);
}
const out = resolve(outArg);
const here = resolve(import.meta.dir, "..");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const SETUP_LIMIT_MS = 90_000;
const END_LIMIT_MS = 150_000;
const SYSTEM_PATH = "/usr/bin:/bin";
const TICKS_OPEN = 3;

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

const CARD = "SWC-1";
const CARD_TEXT =
  "## Goal\n\nx\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n\n## Files\n\nsrc/a/x.ts\n";

/**
 * The stand-in `claude`: it answers the start-up checks, commits one file, waits for the script to
 * store the verify and review of that tree, starts the ship in the background and states the wait.
 */
const STAND_IN = `#!/bin/sh
case "$1" in
  --version | -v) echo "2.0.0 (stand-in)"; exit 0 ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0 ;;
  login) exit 0 ;;
esac
case "$*" in *" -p"* | "-p"*) exit 1 ;; esac
home=$(dirname "$(dirname "$0")")
echo ready
printf '────────────────────────────────────────\\n❯ \\n────────────────────────────────────────\\n'
sleep 4
cd "$DEVD_WORKTREE" || exit 1
echo change >change.txt
git add change.txt
git -c user.name=t -c user.email=t@t commit -qm "Add the change file" >"$home/commit.out" 2>&1
date +%s >"$home/committed"
while [ ! -f "$home/go" ]; do sleep 1; done
devd ship file-c_${CARD} --follow >"$home/ship.out" 2>&1 &
sleep 5
if devd waiting "the ship" --until command:ship >"$home/waiting.out" 2>&1; then
  date +%s >"$home/waiting-stated"
fi
while :; do sleep 1; done
`;

/** The stand-in `gh`: one pull request, a pending check until `release` exists, a real squash merge. */
const GH = `#!/bin/sh
d="@STAND@"
origin="$d/origin.git"
case "$1" in
  --version) echo "gh version 2.0.0 (stand-in)"; exit 0 ;;
esac
branch=$(cat "$d/branch" 2>/dev/null)
view() {
  oid=$(git --git-dir="$origin" rev-parse "refs/heads/$branch")
  merge=null
  merged=null
  if [ "$1" = MERGED ]; then
    merge='{"oid":"'$(cat "$d/merge-commit")'"}'
    merged='"2026-01-01T00:00:00Z"'
  fi
  printf '{"number":1,"url":"https://example.invalid/pull/1","state":"%s","headRefOid":"%s","body":"","mergedAt":%s,"mergeCommit":%s,"changedFiles":1,"createdAt":"2026-01-01T00:00:00Z","mergeStateStatus":"CLEAN","reviewDecision":null,"autoMergeRequest":null,"mergedBy":null}' "$1" "$oid" "$merged" "$merge"
}
state() { if [ -f "$d/merge-commit" ]; then echo MERGED; else echo OPEN; fi; }
case "$1 $2" in
  "pr list")
    if [ -f "$d/pr" ]; then printf '['; view "$(state)"; printf ']'; else printf '[]'; fi ;;
  "pr create") cat >/dev/null; touch "$d/pr"; echo "https://example.invalid/pull/1" ;;
  "pr view") view "$(state)" ;;
  "pr merge")
    cat >/dev/null
    tree=$(git --git-dir="$origin" rev-parse "refs/heads/$branch^{tree}")
    main=$(git --git-dir="$origin" rev-parse refs/heads/main)
    c=$(GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t \\
      git --git-dir="$origin" commit-tree "$tree" -p "$main" -m "squash")
    git --git-dir="$origin" update-ref refs/heads/main "$c"
    echo "$c" >"$d/merge-commit"
    view MERGED ;;
  "api --paginate")
    case "$4" in
      *check-runs*)
        if [ -f "$d/release" ]; then s=completed; c='"success"'; else s=in_progress; c=null; fi
        printf '[{"total_count":1,"check_runs":[{"id":1,"name":"ci","status":"%s","conclusion":%s,"details_url":null}]}]' "$s" "$c" ;;
      *) printf '[{"total_count":0,"statuses":[]}]' ;;
    esac ;;
  "api repos"*)
    echo '{"message":"Branch not protected","status":"404"}'
    exit 1 ;;
  *) echo "stand-in gh: unhandled: $*" >&2; exit 1 ;;
esac
`;

type Cli = { devd: string };
type World = {
  dh: string;
  home: string;
  bin: string;
  repo: string;
  stand: string;
  env: Record<string, string>;
};

function seedWorld(root: string, cli: Cli): World {
  const home = join(root, "home");
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  const stand = join(root, "stand-in");
  mkdirSync(bin, { recursive: true });
  mkdirSync(stand, { recursive: true });
  writeFileSync(join(bin, "claude"), STAND_IN);
  chmodSync(join(bin, "claude"), 0o755);
  for (const t of ["gitleaks", "shellcheck"]) {
    writeFileSync(join(bin, t), "#!/bin/sh\necho 1.0.0\n");
    chmodSync(join(bin, t), 0o755);
  }
  writeFileSync(join(bin, "gh"), GH.replace("@STAND@", stand));
  chmodSync(join(bin, "gh"), 0o755);
  symlinkSync(cli.devd, join(bin, "devd"));
  const origin = join(root, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  symlinkSync(origin, join(stand, "origin.git"));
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
      projects: { p1: { repo, connection: "c", teams: ["SWC"], owns: { projects: ["pp"] } } },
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
  return { dh, home, bin, repo, stand, env };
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

type Sess = {
  session_id: string;
  status: string;
  cwd: string;
  wait_reason: string | null;
  wait_until: string | null;
};
const session = (w: World): Sess | undefined =>
  rows<Sess>(
    w,
    "SELECT session_id, status, cwd, wait_reason, wait_until FROM sessions WHERE role = 'engineer' ORDER BY started_at LIMIT 1",
  )[0];
const eventCount = (w: World, kind: string, extra = ""): number =>
  rows<{ n: number }>(w, `SELECT COUNT(*) AS n FROM events WHERE kind = '${kind}' ${extra}`)[0]
    ?.n ?? 0;
const shipEvents = (w: World, kind: string): number =>
  eventCount(w, kind, `AND data LIKE '%"command":"ship"%'`);
const tmux = (w: World, sid: string, ...args: string[]): Out =>
  sh("tmux", ["-L", `devd-${sid}`, ...args], {
    env: { PATH: SYSTEM_PATH, HOME: w.home },
    seconds: 20,
  });

type Facts = {
  ran: boolean;
  shipStarted: boolean;
  waitStated: boolean;
  ticksOpen: number;
  stopped: boolean;
  stopBeforeEnd: boolean;
  commandOk: boolean;
  commandFailed: boolean;
  merged: boolean;
};

/** True when `tick.wait-stop` was stored before the first end of the ship command. */
function stopBeforeEnd(w: World): boolean {
  const first = (kind: string, extra = ""): number =>
    rows<{ id: number | null }>(
      w,
      `SELECT MIN(id) AS id FROM events WHERE kind = '${kind}' ${extra}`,
    )[0]?.id ?? Number.POSITIVE_INFINITY;
  const ship = `AND data LIKE '%"command":"ship"%'`;
  return (
    first("tick.wait-stop") < Math.min(first("command.ok", ship), first("command.failed", ship))
  );
}

/** Reads the end facts of a run from the store and the stand-in's files. */
function collect(name: string, w: World, facts: Facts): void {
  facts.stopped = eventCount(w, "tick.wait-stop") > 0;
  facts.stopBeforeEnd = stopBeforeEnd(w);
  facts.commandOk = shipEvents(w, "command.ok") > 0;
  facts.commandFailed = shipEvents(w, "command.failed") > 0;
  facts.merged = existsSync(join(w.stand, "merge-commit"));
  stopShips();
  say(`${name}: ${JSON.stringify(facts)}`);
  for (const f of ["ship.out", "waiting.out", "commit.out"])
    if (existsSync(join(w.dh, f)))
      say(`${name}: ${f}: ${readFileSync(join(w.dh, f), "utf8").trim().slice(0, 300)}`);
}

/** Runs the tick passes while the pull request is open; counts those that kept the session. */
async function openPasses(w: World, waitStated: boolean): Promise<number> {
  let kept = 0;
  for (let i = 0; i < TICKS_OPEN; i++) {
    const tick = devd(w, ["tick"], 60);
    const open =
      shipEvents(w, "command.ok") + shipEvents(w, "command.failed") === 0 &&
      !existsSync(join(w.stand, "merge-commit"));
    if (tick.status === 0 && open && waitStated && eventCount(w, "tick.wait-stop") === 0) kept++;
    await sleep(3000);
  }
  return kept;
}

/** One run: the Engineer ships and waits; `devd tick` runs while the pull request stays open. */
async function run(name: string, cli: Cli): Promise<Facts> {
  const root = join(out, name);
  mkdirSync(root, { recursive: true });
  const w = seedWorld(root, cli);
  const facts: Facts = {
    ran: false,
    shipStarted: false,
    waitStated: false,
    ticksOpen: 0,
    stopped: false,
    stopBeforeEnd: false,
    commandOk: false,
    commandFailed: false,
    merged: false,
  };
  const seed = (body: string) =>
    must(
      sh(process.execPath, [
        "-e",
        `const { Store } = await import(${JSON.stringify(join(here, "src/core/store.ts"))});
         const { systemClock: clock } = await import(${JSON.stringify(join(here, "src/core/clock.ts"))});
         const { specPass } = await import(${JSON.stringify(join(here, "test/helpers/spec-pass.ts"))});
         const { storeVerify, storeReview } = await import(${JSON.stringify(join(here, "test/helpers/ship-repo.ts"))});
         const o = Store.open(${JSON.stringify(join(w.dh, "devd.db"))}, clock);
         if (!o.ok) throw new Error("store");
         const s = o.value;
         ${body}
         s.close();`,
      ]),
      "seed",
    );
  seed(`
    s.saveCardText({ card_id: "${CARD}", connection: "c", title: "Card", description: ${JSON.stringify(CARD_TEXT)}, saved_at: clock.now() });
    for (const k of ["${CARD}", "file-c_${CARD}"]) specPass(s, k, ${JSON.stringify(CARD_TEXT)}, "Card");`);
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
    return facts;
  }
  const first = session(w);
  if (first === undefined) return facts;
  cleanups.push(() => {
    tmux(w, first.session_id, "kill-server");
  });
  facts.ran = true;
  const marked = (file: string) => existsSync(join(w.dh, file));
  // The stand-in commits; the script stores the verify and the review of that tree.
  const setupEnd = Date.now() + SETUP_LIMIT_MS;
  while (Date.now() < setupEnd && !marked("committed")) await sleep(1000);
  if (!marked("committed")) {
    say(`${name}: the Engineer made no commit in ${first.cwd}`);
    return facts;
  }
  const cwd = first.cwd;
  const branch = git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  writeFileSync(join(w.stand, "branch"), branch);
  git(cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  git(cwd, "fetch", "-q", "origin");
  const base = git(cwd, "merge-base", "HEAD", "refs/remotes/origin/main");
  const tree = git(cwd, "rev-parse", "HEAD^{tree}");
  seed(`
    const key = { base: ${JSON.stringify(base)}, tree: ${JSON.stringify(tree)} };
    storeVerify(s, "file-c_${CARD}", key, true);
    storeReview(s, "file-c_${CARD}", key, "PASS");`);
  writeFileSync(join(w.dh, "go"), "go\n");
  const waitEnd = Date.now() + SETUP_LIMIT_MS;
  while (Date.now() < waitEnd && !marked("waiting-stated")) await sleep(1000);
  facts.shipStarted = shipEvents(w, "command.started") > 0;
  facts.waitStated = marked("waiting-stated") && session(w)?.wait_until === "command:ship";
  facts.ticksOpen = await openPasses(w, facts.waitStated);
  writeFileSync(join(w.stand, "release"), "release\n");
  const end = Date.now() + END_LIMIT_MS;
  while (Date.now() < end && shipEvents(w, "command.ok") + shipEvents(w, "command.failed") === 0) {
    devd(w, ["tick"], 60);
    await sleep(3000);
  }
  await sleep(2000);
  collect(name, w, facts);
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
/** The ship of an earlier run lives in its own unit and polls on: stop the scratch card's units. */
const stopShips = () => {
  sh("systemctl", ["--user", "stop", `devd-ship-file-c_${CARD}-*.service`], { cwd: here });
};
stopShips();
cleanups.push(stopShips);
try {
  const cli = build(join(out, "build-tree"));
  const tree = await run("tree", cli);
  read(tree.ran, "tree: the Engineer started");
  read(tree.shipStarted, "tree: the ship command stored command.started");
  read(tree.waitStated, "tree: the wait on command:ship was stated");
  read(tree.ticksOpen === TICKS_OPEN, `tree: ${tree.ticksOpen} tick passes with the session kept`);
  read(!tree.stopped, "tree: the session was never stopped");
  read(tree.commandOk, "tree: the ship command stored command.ok");
  read(tree.merged, "tree: the pull request merged");
  if (!installed) {
    const rev = flag("--base") ?? git(here, "merge-base", "HEAD", "origin/main");
    say(`base commit: ${rev}`);
    const base = await run("base", build(join(out, "build-base"), rev));
    read(base.ran, "base: the Engineer started");
    read(base.stopBeforeEnd, "base: the session was stopped before the ship stored an end");
  }
  read(
    Date.now() - started < 600_000,
    `the run took ${Math.round((Date.now() - started) / 1000)} s`,
  );
} catch (e) {
  say(`the run failed: ${e instanceof Error ? e.message : String(e)}`);
  finish("FAIL");
}
finish(failures === 0 ? "PASS" : "FAIL");
