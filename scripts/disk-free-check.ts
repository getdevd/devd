// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * A real run of the disk rule of `devd spawn engineer`: a disk is full by its free space only.
 * Each case uses a scratch devd home on one machine (hq), a file tracker, one card with a passed
 * text review, a scratch git repo, a real tmux session and a stand-in `claude` that stays alive
 * and calls no model. Only the disk reading in the scratch store is made up.
 *   - 95% used with 50 GiB free: `devd spawn` exits 0, the store holds one running Engineer and
 *     its tmux session is alive.
 *   - 60% used with 10 GiB free (under the critical line of 15 GiB): `devd spawn` exits non-zero,
 *     names the critical free-space line, and the store holds no Engineer.
 *   - The base commit refuses the first reading for the disk.
 *   bun scripts/disk-free-check.ts --out <dir> [--base REV]   this tree, then the base commit
 *   bun scripts/disk-free-check.ts --installed --out <dir>    the `devd` on PATH, no base run
 * --base REV: the base commit (default: the parent of the first commit that added this script).
 * --installed: ends with RESULT: CANNOT JUDGE when the release of the installed `devd` does not
 * hold the head commit of this checkout. It changes no store outside its scratch folder.
 * Last line: RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit 0, 1, 2.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const installed = argv.includes("--installed");
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/disk-free-check.ts [--installed] [--base REV] --out <dir>");
  process.exit(2);
}
const out = resolve(outArg);
const here = resolve(import.meta.dir, "..");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const SYSTEM_PATH = "/usr/bin:/bin";
const GIB = 1024 ** 3;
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

const CARD = "DFC-1";
const CARD_TEXT =
  "## Goal\n\nx\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n\n## Files\n\nsrc/a/x.ts\n";

/** The stand-in `claude`: it answers the start-up checks, then stays alive. */
const STAND_IN = `#!/bin/sh
case "$1" in
  --version | -v) echo "2.0.0 (stand-in)"; exit 0 ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0 ;;
  login) exit 0 ;;
esac
echo ready
printf '────────────────────────────────────────\\n❯ \\n────────────────────────────────────────\\n'
while :; do sleep 1; done
`;

type Cli = { devd: string };
type World = { dh: string; home: string; bin: string; repo: string; env: Record<string, string> };
type Reading = { percent: number; free: number; critical: boolean };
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
      projects: { p1: { repo, connection: "c", teams: ["DFC"], owns: { projects: ["pp"] } } },
      tick: { auto_spawn: false, start_without_tl: true },
      machines: { hq: { slots: 1 } },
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
  // A missing store or a failed query throws: it is never read as "no rows".
  const file = join(w.dh, "devd.db");
  if (!existsSync(file)) throw new Error(`no store at ${file}`);
  const db = new Database(file, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 10000");
    return db.query<T, []>(sql).all();
  } finally {
    db.close();
  }
}

type Sess = { session_id: string; status: string };
const sessions = (w: World): Sess[] =>
  rows<Sess>(w, "SELECT session_id, status FROM sessions WHERE role = 'engineer'");
const tmux = (w: World, sid: string, ...args: string[]): Out =>
  sh("tmux", ["-L", `devd-${sid}`, ...args], {
    env: { PATH: SYSTEM_PATH, HOME: w.home },
    seconds: 20,
  });

type Facts = { code: number; text: string; engineers: Sess[]; alive: boolean };

/**
 * `devd spawn` also refuses a host whose 1-minute load is above its core count. That reading is
 * live and cannot be made up, so the run waits for a quiet host and cannot judge on a busy one.
 */
async function quietHost(): Promise<void> {
  const end = Date.now() + 150_000;
  while ((loadavg()[0] ?? 0) > availableParallelism() && Date.now() < end) await sleep(5000);
  const load = loadavg()[0] ?? 0;
  if (load > availableParallelism()) {
    say(`the host load ${load.toFixed(1)} stays above ${availableParallelism()} cores`);
    finish("CANNOT JUDGE");
  }
}

/** One case: the scratch store gets the reading, then the real `devd spawn engineer` runs. */
async function run(name: string, cli: Cli, reading: Reading): Promise<Facts> {
  await quietHost();
  const root = join(out, name);
  mkdirSync(root, { recursive: true });
  const w = seedWorld(root, cli);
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
       s.appendEvent("machine.disk-read", { machine: "hq", percent: ${reading.percent}, available_bytes: ${reading.free * GIB}, critical: ${reading.critical} });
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
  const text = `${spawn.stdout}\n${spawn.stderr}`.trim();
  say(
    `${name}: devd spawn engineer: exit ${spawn.status}: ${text.slice(0, 200).replace(/\n/g, " | ")}`,
  );
  const engineers = sessions(w);
  for (const e of engineers)
    cleanups.push(() => {
      tmux(w, e.session_id, "kill-server");
    });
  const first = engineers[0];
  const alive = first !== undefined && tmux(w, first.session_id, "has-session").status === 0;
  const facts = { code: spawn.status, text, engineers, alive };
  say(
    `${name}: engineers ${engineers.map((e) => e.status).join(",") || "none"}, tmux alive: ${alive}`,
  );
  // Stop the session at the end of the case.
  if (first !== undefined) {
    const killed = tmux(w, first.session_id, "kill-server");
    read(killed.status === 0, `${name}: the tmux server of the session was stopped`);
    read(
      tmux(w, first.session_id, "has-session").status !== 0,
      `${name}: the session is gone after the stop`,
    );
  }
  return facts;
}

const BIG: Reading = { percent: 95, free: 50, critical: false };
const SMALL: Reading = { percent: 60, free: 10, critical: true };

function build(to: string, rev?: string): Cli {
  if (installed) {
    const found = Bun.which("devd");
    if (found === null) {
      say("no devd on the search path");
      return finish("CANNOT JUDGE");
    }
    const version = sh(found, ["--version"]).stdout.split(/\s+/)[0] ?? "";
    const commit = sh("git", ["rev-parse", "HEAD"], { cwd: here }).stdout;
    const held =
      version !== "" &&
      sh("git", ["merge-base", "--is-ancestor", commit, `refs/tags/v${version}`], { cwd: here })
        .status === 0;
    say(`the installed devd: ${found} (version ${version}); holds the head commit: ${held}`);
    if (!held) return finish("CANNOT JUDGE");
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

try {
  const cli = build(join(out, "build-tree"));
  const full = await run("small-disk", cli, SMALL);
  read(full.code !== 0, "60% used, 10 GiB free: devd spawn exits non-zero");
  read(full.text.includes("critical free-space line"), "the refusal names the free-space line");
  read(full.engineers.length === 0, "the store holds no Engineer");
  const big = await run("big-disk", cli, BIG);
  read(big.code === 0, "95% used, 50 GiB free: devd spawn exits 0");
  read(
    big.engineers.length === 1 && big.engineers[0]?.status === "running",
    "the store holds one running Engineer",
  );
  read(big.alive, "its tmux session is alive");
  if (!installed) {
    const rev =
      flag("--base") ??
      git(here, "log", "--diff-filter=A", "--format=%H", "-1", "--", "scripts/disk-free-check.ts") +
        "^";
    say(`base commit: ${rev}`);
    const base = await run("base", build(join(out, "build-base"), rev), BIG);
    read(base.code !== 0 && base.engineers.length === 0, "base: the first reading is refused");
    read(/disk/.test(base.text), "base: the refusal is for the disk");
  }
} catch (e) {
  say(`the run failed: ${e instanceof Error ? e.message : String(e)}`);
  finish("FAIL");
}
finish(failures === 0 ? "PASS" : "FAIL");
