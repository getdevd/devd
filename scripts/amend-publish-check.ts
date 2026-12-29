// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Real run: a sandboxed Engineer amends its own commit and verifies it again.
 *
 * usage: bun scripts/amend-publish-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch devd home on a Mac platform (`DEVD_SESSION_PLATFORM=darwin`), so the Engineer
 * of the card runs in the sandbox with a private git folder. A stand-in `claude` and a stand-in
 * `srt` are first on the path: no model is called and nothing is really sandboxed. The stand-in
 * `claude` commits a change, runs `devd verify`, amends the commit (message and a file) and runs
 * `devd verify` again.
 *   - head: both runs exit 0, and the store holds a static pass for the tree of each commit;
 *   - base commit (--base, default: the parent of the commit that added this script): the second
 *     run exits 1 and its output names the published head.
 *
 * --installed: the head steps only, with the installed `devd`. It ends with RESULT: CANNOT JUDGE
 * when the release of the installed `devd` does not hold the head commit of this checkout.
 * It reads and writes only its scratch folder. The session is stopped at the end.
 *
 * The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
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

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/amend-publish-check.ts --out DIR [--installed] [--base REV]");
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
const sessions: { id: string }[] = [];
const SYSTEM_PATH = "/usr/bin:/bin";
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  // The sessions stop before the result is written. A session that is still alive fails the run.
  const env = { PATH: SYSTEM_PATH, XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? 1000}` };
  // A session counts as stopped only when its manager says so: a timeout, a signal or any other
  // answer is not proof, and fails the run.
  const gone = (cmd: string, args: string[], absent: (code: number, err: string) => boolean) => {
    const r = spawnSync(cmd, args, { env, timeout: 15_000, encoding: "utf8" });
    return r.status !== null && absent(r.status, `${r.stderr ?? ""}`);
  };
  let final = result;
  for (const s of sessions) {
    spawnSync("systemctl", ["--user", "stop", `devd-session-${s.id}`], { env, timeout: 15_000 });
    spawnSync("tmux", ["-L", `devd-${s.id}`, "kill-server"], { env, timeout: 15_000 });
    // systemctl is-active: 3 is inactive and 4 is no such unit. tmux: 1 with "no server" or "can't find".
    const stopped =
      gone(
        "systemctl",
        ["--user", "is-active", "--quiet", `devd-session-${s.id}`],
        (code) => code === 3 || code === 4,
      ) &&
      gone(
        "tmux",
        ["-L", `devd-${s.id}`, "has-session", "-t", `devd-${s.id}`],
        (code, err) =>
          code === 1 &&
          /no server running|can't find session|error connecting to .*\(No such file or directory\)/.test(
            err,
          ),
      );
    say(`${stopped ? "ok  " : "FAIL"} the session ${s.id} is stopped`);
    if (!stopped) final = "FAIL";
  }
  say(`RESULT: ${final}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(final === "PASS" ? 0 : final === "FAIL" ? 1 : 2);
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

const CARD = "AMD-1";
const CARD_TEXT =
  "## Goal\n\nx\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n\n## Files\n\nsrc/a/x.ts\n";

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
s.close();
`;

/**
 * The stand-in `claude`. For the checks of a start it answers like a login; in a session it shows
 * the input box, then, in the worktree, commits, verifies, amends and verifies again. It writes
 * what it saw to the folder `$NOTES`, and a `done` file at the end.
 */
const standin = (notes: string): string => `#!/bin/sh
case "$1" in
  --version | -v) echo "2.0.0 (Claude Code stand-in)"; exit 0 ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0 ;;
  login) exit 0 ;;
esac
notes="${notes}"
mkdir -p "$notes"
rule='────────────────────────────────────────'
echo ready
printf '%s\\n❯ \\n%s\\n\\033[2A\\033[2C' "$rule" "$rule"
(
  cd "$PWD" || exit 1
  card=$DEVD_CARD
  mkdir -p .devd
  echo '{"no_behaviour": "a check of the publication"}' > .devd/check.json
  echo one > amended.txt
  git add -- amended.txt
  git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q -m "Add the first text"
  git rev-parse 'HEAD^{tree}' > "$notes/tree1"
  git rev-parse HEAD > "$notes/head1"
  devd verify --card "$card" --check .devd/check.json > "$notes/verify1.out" 2>&1
  echo $? > "$notes/verify1.code"
  echo two > amended.txt
  git add -- amended.txt
  git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q --amend -m "Add the amended text"
  git rev-parse 'HEAD^{tree}' > "$notes/tree2"
  devd verify --card "$card" --check .devd/check.json > "$notes/verify2.out" 2>&1
  echo $? > "$notes/verify2.code"
  echo done > "$notes/done"
) > "$notes/run.log" 2>&1 &
trap 'exit 0' TERM HUP INT
while :; do sleep 1; done
`;

type World = { dh: string; home: string; bin: string; repo: string; env: Record<string, string> };

function seedWorld(root: string, devd: string, notes: string): World {
  const home = join(root, "home");
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dh, "shim"), { recursive: true });
  writeFileSync(join(bin, "claude"), standin(notes));
  chmodSync(join(bin, "claude"), 0o755);
  // A stand-in `srt`: it runs the command that follows `--settings <file>`, with no sandbox.
  writeFileSync(join(bin, "srt"), '#!/bin/sh\nshift 2\n[ "$1" = -- ] && shift\nexec "$@"\n');
  chmodSync(join(bin, "srt"), 0o755);
  for (const t of ["gitleaks", "shellcheck", "gh"]) {
    writeFileSync(join(bin, t), "#!/bin/sh\necho 1.0.0\n");
    chmodSync(join(bin, t), 0o755);
  }
  symlinkSync(devd, join(bin, "devd"));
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
      projects: { p1: { repo, connection: "c", teams: ["AMD"], owns: { projects: ["pp"] } } },
      tick: { auto_spawn: true, start_without_tl: true, ready_floor: 5 },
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
    DEVD_GROOM_PLATFORM: "darwin",
    DEVD_SESSION_PLATFORM: "darwin",
    DEVD_ALLOW_SOURCE_MIGRATION: "1",
  };
  writeFileSync(join(root, "seed.ts"), SEED);
  must(sh(process.execPath, [join(root, "seed.ts"), here, join(dh, "devd.db")]), "seed");
  return { dh, home, bin, repo, env };
}

function query<T>(w: World, sql: string): T[] {
  const file = join(w.dh, "devd.db");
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
  codes: [string, string];
  outputs: [string, string];
  trees: [string, string];
  head1: string;
  passes: string[];
};

const read = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");

/** Runs `devd poll` until the Engineer exists and its stand-in is done, then reads the facts. */
async function phase(tag: string, cli: { devd: string; tree: string }): Promise<Facts> {
  say(`--- phase ${tag}`);
  const root = join(out, tag);
  const notes = join(root, "notes");
  const w = seedWorld(root, cli.devd, notes);
  const devd = join(w.bin, "devd");
  const engineers = () =>
    query<{ session_id: string }>(
      w,
      `SELECT session_id FROM sessions WHERE role = 'engineer' AND card_id LIKE '%${CARD}%'`,
    );
  const end = Math.min(Date.now() + 150_000, DEADLINE - 30_000);
  let polls = 0;
  while (Date.now() < end && engineers().length === 0) {
    polls += 1;
    const r = sh(devd, ["poll"], { cwd: w.repo, env: w.env, seconds: 90 });
    say(`devd poll ${polls}: exit ${r.status}`);
    if (engineers().length === 0) await sleep(3000);
  }
  for (const e of engineers()) sessions.push({ id: e.session_id });
  const waitEnd = Math.min(Date.now() + 240_000, DEADLINE - 30_000);
  while (Date.now() < waitEnd && !existsSync(join(notes, "done"))) await sleep(2000);
  const facts: Facts = {
    started: engineers().length > 0,
    codes: [read(join(notes, "verify1.code")), read(join(notes, "verify2.code"))],
    outputs: [read(join(notes, "verify1.out")), read(join(notes, "verify2.out"))],
    head1: read(join(notes, "head1")),
    trees: [read(join(notes, "tree1")), read(join(notes, "tree2"))],
    passes: query<{ tree_id: string }>(
      w,
      "SELECT tree_id FROM verifications WHERE stage = 'static' AND passed = 1",
    ).map((r) => r.tree_id),
  };
  say(`${tag}: started ${facts.started}, verify exit codes ${facts.codes.join(", ")}`);
  for (const [i, o] of facts.outputs.entries())
    say(`${tag}: verify ${i + 1} output: ${o.split("\n").slice(-3).join(" | ").slice(0, 400)}`);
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

function judgeHead(f: Facts): void {
  check(f.started, "devd started a sandboxed Engineer for the card");
  check(f.codes[0] === "0", `the first devd verify exits 0 (${f.codes[0] || "no run"})`);
  check(f.codes[1] === "0", `the second devd verify exits 0 (${f.codes[1] || "no run"})`);
  check(f.trees[0] !== "" && f.trees[0] !== f.trees[1], "the amend changed the tree");
  check(
    f.trees.every((t) => t !== "" && f.passes.includes(t)),
    "the store holds a static pass for the first and for the amended commit",
  );
}

async function main(): Promise<void> {
  if (installed) {
    const h = held();
    say(
      `installed version: ${h.version || "(unreadable)"}; head commit ${h.commit || "(unreadable)"}`,
    );
    if (!h.held) {
      say("the release of the installed devd does not hold the head commit of this checkout");
      return finish("CANNOT JUDGE");
    }
    judgeHead(await phase("installed", { devd: Bun.which("devd") ?? "devd", tree: here }));
    return finish(failures === 0 ? "PASS" : "FAIL");
  }
  judgeHead(await phase("this", build(join(out, "this-cli"), undefined)));
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/amend-publish-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  say(`base commit ${base}`);
  const f = await phase("base", build(join(out, "base-cli"), base));
  check(f.codes[0] === "0", `base: the first devd verify exits 0 (${f.codes[0] || "no run"})`);
  check(f.codes[1] === "1", `base: the second devd verify exits 1 (${f.codes[1] || "no run"})`);
  check(
    f.head1 !== "" && new RegExp(`published ${f.head1}\\b`).test(f.outputs[1]),
    "base: the second output names the first commit as the published head",
  );
  finish(failures === 0 ? "PASS" : "FAIL");
}

try {
  await main();
} catch (e) {
  say(`the run failed: ${String(e).slice(0, 300)}`);
  finish("FAIL");
}
