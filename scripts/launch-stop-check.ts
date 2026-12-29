// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Real run of the launch stop that ends by itself.
 *
 * usage: bun scripts/launch-stop-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch devd home with a scratch repo, a file tracker, one ready card with a stored spec
 * PASS and a `tick.launch-stop` event. A stand-in `claude` (the provider shim) stays alive: no
 * model is called. The real CLI command `devd tick` of this checkout runs. With a stop that is 11
 * minutes old the card gets a running Engineer. With a stop that is 1 minute old no Engineer
 * starts. The same two runs with the devd of the base commit (--base, default: the parent of the
 * commit that added this script) start no Engineer in either case.
 *
 * --installed: the two runs with the installed `devd` only, no base run. It ends with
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
  console.error("usage: bun scripts/launch-stop-check.ts --out DIR [--installed] [--base REV]");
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
const SESSION_ENV = {
  PATH: "/usr/bin:/bin",
  XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? 1000}`,
};
/** The tmux probe of a session: its exit status, or null when the probe failed or timed out. */
const probe = (id: string): number | null =>
  spawnSync("tmux", ["-L", `devd-${id}`, "has-session"], { env: SESSION_ENV, timeout: 15_000 })
    .status;
/** True when the tmux server of the session answers: the stand-in process is alive. */
const alive = (id: string): boolean => probe(id) === 0;
/** True only when tmux itself says the session is absent (exit 1); a probe error is not proof. */
const gone = (id: string): boolean => probe(id) === 1;
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  // The cleanup runs before the result, each call bounded; a session that stays alive is a FAIL.
  let last = result;
  for (const s of sessions) {
    spawnSync("systemctl", ["--user", "stop", `devd-session-${s.id}`], {
      env: SESSION_ENV,
      timeout: 15_000,
    });
    spawnSync("tmux", ["-L", `devd-${s.id}`, "kill-server"], { env: SESSION_ENV, timeout: 15_000 });
    if (!gone(s.id)) {
      say(`the session ${s.id} is not confirmed stopped after the stop`);
      last = "FAIL";
    }
  }
  say(`RESULT: ${last}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(last === "PASS" ? 0 : last === "FAIL" ? 1 : 2);
};
const SYSTEM_PATH = "/usr/bin:/bin";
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

const CARD = "LST-1";
const CARD_TEXT =
  "## Goal\n\nx\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n\n## Files\n\nsrc/a/x.ts\n";

/** The seed of the store, written by the Store of this tree: the card text and a spec PASS. */
const SEED = `import { join } from "node:path";
const [tree, db, ageMin] = process.argv.slice(2);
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
const o2 = Store.open(db, { ...clock, now: () => clock.now() - Number(ageMin) * 60000 });
if (!o2.ok) throw new Error("store");
o2.value.appendEvent("tick.launch-stop", { project: "p1", error: "no login" });
o2.value.close();
`;

type World = { dh: string; home: string; bin: string; repo: string; env: Record<string, string> };

function seedWorld(root: string, devd: string, age: number): World {
  const home = join(root, "home");
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dh, "shim"), { recursive: true });
  copyFileSync(join(here, "test/fixtures/provider-shim/claude"), join(bin, "claude"));
  chmodSync(join(bin, "claude"), 0o755);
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
      projects: { p1: { repo, connection: "c", teams: ["LST"], owns: { projects: ["pp"] } } },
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
    DEVD_ALLOW_SOURCE_MIGRATION: "1",
  };
  writeFileSync(join(root, "seed.ts"), SEED);
  must(
    sh(process.execPath, [join(root, "seed.ts"), here, join(dh, "devd.db"), String(age)]),
    "seed",
  );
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

/** Runs `devd tick` a few times, then reports whether an Engineer exists for the card. */
async function phase(
  tag: string,
  cli: { devd: string; tree: string },
  age: number,
): Promise<boolean> {
  say(`--- phase ${tag}: the stop is ${age} minutes old`);
  const w = seedWorld(join(out, tag), cli.devd, age);
  const devd = join(w.bin, "devd");
  const engineers = () =>
    query<{ session_id: string }>(
      w,
      `SELECT session_id FROM sessions WHERE role = 'engineer' AND status = 'running' AND card_id LIKE '%${CARD}%'`,
    );
  const end = Math.min(Date.now() + 60_000, DEADLINE - 30_000);
  let runs = 0;
  while (Date.now() < end && runs < 3 && engineers().length === 0) {
    runs += 1;
    const r = sh(devd, ["tick"], { cwd: w.repo, env: w.env, seconds: 90 });
    say(`devd tick ${runs}: exit ${r.status}`);
    if (r.status !== 0) {
      say(`devd tick failed: ${(r.stderr || r.stdout).slice(0, 300)}`);
      return finish("FAIL");
    }
    if (engineers().length === 0) await sleep(2000);
  }
  for (const e of engineers()) sessions.push({ id: e.session_id });
  // A started Engineer counts only while its stand-in process is alive.
  const started = engineers().some((e) => alive(e.session_id));
  say(`${tag}: Engineer started: ${started}`);
  return started;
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
    const cli = { devd: Bun.which("devd") ?? "devd", tree: here };
    check(await phase("installed-old", cli, 11), "a stop of 11 minutes: an Engineer starts");
    check(!(await phase("installed-new", cli, 1)), "a stop of 1 minute: no Engineer starts");
    return finish(failures === 0 ? "PASS" : "FAIL");
  }
  const cli = build(join(out, "this-cli"), undefined);
  check(await phase("this-old", cli, 11), "a stop of 11 minutes: an Engineer starts");
  check(!(await phase("this-new", cli, 1)), "a stop of 1 minute: no Engineer starts");
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/launch-stop-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  say(`base commit ${base}`);
  const old = build(join(out, "base-cli"), base);
  check(!(await phase("base-old", old, 11)), "base, a stop of 11 minutes: no Engineer starts");
  check(!(await phase("base-new", old, 1)), "base, a stop of 1 minute: no Engineer starts");
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
