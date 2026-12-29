// Real run of the stall alarm: a verifier that is silent for 10 minutes is no dead test run.
//
// usage: bun scripts/verifier-idle-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home with a running verifier and a running Engineer, each in a real tmux
// session on its own socket, each with a transcript file that is 10 minutes old. `devd poll` runs.
// The store must then hold one message with "has shown no activity" for the Engineer and none
// for the verifier. The same steps with the devd of the base commit (--base, default: the parent
// of the commit that added this script) must give one message for each.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It reads and writes only its scratch folder, its own tmux sockets and its two
// systemd user units, which it stops at the end.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
import { Database } from "bun:sqlite";
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";
import { Store } from "../src/core/store.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error("usage: bun scripts/verifier-idle-check.ts --out DIR [--installed] [--base REV]");
  process.exit(2);
}
const installed = argv.includes("--installed");
const outDir: string = out;
mkdirSync(out, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
/** Stops what a phase started; `finish` runs it, so no exit path leaves a session behind. */
let cleanup: (() => void) | undefined;
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  const stop = cleanup;
  cleanup = undefined;
  stop?.();
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
/** The environment of a child: the session and tool variables of the caller never reach the scratch run. */
const cleanEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)),
  );
/** One deadline for the whole run: 9 minutes 30 s, so the report is written inside 10 minutes. */
const DEADLINE = systemClock.now() + 570_000;
const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
) => {
  const left = Math.floor((DEADLINE - systemClock.now()) / 1000) - 10;
  if (left < 1) {
    say("the run passed its deadline of 10 minutes");
    finish("FAIL");
  }
  const r = spawnSync("timeout", ["-k", "10", String(Math.min(o.seconds ?? 120, left)), ...cmd], {
    cwd: o.cwd ?? here,
    env: { ...cleanEnv(), ...o.env },
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const git = (cwd: string, ...args: string[]): string => {
  // No global or system Git config, signing or hooks of the caller reach the scratch repository.
  const r = sh(
    ["git", "-C", cwd, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    {
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    },
  );
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

const Row = z.record(z.string(), z.unknown());
const rows = (home: string, sql: string): Record<string, unknown>[] => {
  const db = new Database(join(home, "devd.db"), { readonly: true });
  try {
    return db
      .query(sql)
      .all()
      .map((r) => Row.parse(r));
  } finally {
    db.close();
  }
};

/** Builds the CLI of this tree, or of the commit `base`, into `dir/bin`. */
function build(dir: string, base: string | undefined): string {
  const bin = join(dir, "bin");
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
  const commit = sh(["git", "-C", here, "rev-parse", "HEAD"]).out;
  if (version === "" || commit === "") return { version, commit, held: false };
  const tag = `refs/tags/v${version}`;
  const held = sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, tag]).code === 0;
  return { version, commit, held };
}

const ALARM = "has shown no activity";
const IDLE_AGE_S = 600;
type Pane = {
  readonly id: string;
  readonly card: string;
  readonly name: string;
  readonly verifier: boolean;
};
// The ids are new for each run: the unit and the tmux socket of a session carry its id, so two
// runs at once, or a unit left by an earlier run, cannot stop each other's sessions.
const RUN = randomUUID().slice(-12);
const VERIFIER: Pane = {
  id: `00000000-0000-4000-8000-${RUN}`,
  card: "CHK-1",
  name: "ver:CHK-1",
  verifier: true,
};
const ENGINEER: Pane = {
  id: `10000000-0000-4000-8000-${RUN}`,
  card: "CHK-2",
  name: "eng:CHK-2",
  verifier: false,
};
const SESSIONS: readonly Pane[] = [VERIFIER, ENGINEER];

/** A scratch devd home with a project and a file tracker with both cards In Progress. */
function seedHome(root: string): { home: string; scratchHome: string } {
  const scratchHome = join(root, "home");
  const home = join(scratchHome, ".devd");
  mkdirSync(home, { recursive: true });
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const tracker = join(root, "tracker.json");
  const states = {
    backlog: "Backlog",
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
  };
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
      projects: [{ id: "pp1", name: "proj" }],
      cards: SESSIONS.map((c) => ({
        id: c.card,
        title: `Card ${c.card}`,
        state: "In Progress",
        project: "proj",
        description: "# Card\n\n## Goal\n\nA goal.\n",
      })),
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: { local: { kind: "file", file: tracker, states } },
      projects: { proj: { repo, connection: "local", teams: ["CHK"] } },
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-opus-5-5" }],
      claude_model: "worker",
    }),
  );
  writeFileSync(join(home, "decisions.md"), "# Decisions\nUse bun.\n");
  return { home, scratchHome };
}

/** Stores the two running Engineer sessions, as spawn would. */
function seedStore(home: string, root: string): void {
  const opened = Store.open(join(home, "devd.db"), systemClock);
  if (!opened.ok) {
    say("cannot open the scratch store");
    finish("FAIL");
    return;
  }
  for (const s of SESSIONS) {
    mkdirSync(join(root, s.card), { recursive: true });
    opened.value.insertSession({
      session_id: s.id,
      name: s.name,
      role: "engineer",
      card_id: s.card,
      project: "proj",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: join(root, s.card),
      status: "running",
      started_at: systemClock.now(),
      ...(s.verifier ? { verifier: true } : {}),
    });
  }
  opened.value.close();
}

/** Starts a real tmux session on the socket of a session, held open by a systemd user unit. */
function startPane(env: Record<string, string>, id: string): boolean {
  const socket = `devd-${id}`;
  // devd reads a session as live when its systemd user unit is active and its tmux socket exists,
  // so the unit holds the session open for as long as the tmux session lives.
  const keep = `tmux -L ${socket} new-session -d -s ${socket} -x 120 -y 30 "sleep 100000" && while tmux -L ${socket} has-session -t ${socket}; do sleep 1; done`;
  const r = sh(
    [
      "systemd-run",
      "--user",
      "--collect",
      `--unit=devd-session-${id}`,
      `--setenv=TMUX_TMPDIR=${env.TMUX_TMPDIR ?? ""}`,
      "sh",
      "-c",
      keep,
    ],
    { env },
  );
  return r.code === 0;
}

/** Waits up to 20 s until the tmux session of a session answers. */
function paneUp(env: Record<string, string>, id: string): boolean {
  for (let i = 0; i < 20; i++) {
    const r = sh(["tmux", "-L", `devd-${id}`, "has-session", "-t", `devd-${id}`], { env });
    if (r.code === 0) return true;
    sh(["sleep", "1"]);
  }
  return false;
}

/** Writes the transcript of a session, with a last write `IDLE_AGE_S` seconds ago. */
function writeTranscript(scratchHome: string, id: string): void {
  const dir = join(scratchHome, ".claude", "projects", "scratch");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, "{}\n");
  const old = new Date(systemClock.now() - IDLE_AGE_S * 1000);
  utimesSync(file, old, old);
}

/** Starts both tmux sessions and checks each answers; false when one does not. */
function startPanes(env: Record<string, string>): boolean {
  let all = true;
  for (const s of SESSIONS) {
    const up = startPane(env, s.id) && paneUp(env, s.id);
    check(up, `a real tmux session runs for ${s.name}`);
    all = all && up;
  }
  return all;
}

/** The cards of the sessions whose systemd unit is no longer active. */
const unitsEnded = (env: Record<string, string>): string[] =>
  SESSIONS.filter(
    (x) => sh(["systemctl", "--user", "is-active", `devd-session-${x.id}`], { env }).code !== 0,
  ).map((x) => x.card);

const messages = (home: string, p: Pane): number =>
  rows(home, "SELECT text FROM messages").filter((m) => {
    const t = String(m.text);
    return t.includes(ALARM) && t.includes(p.name);
  }).length;

/** One phase: two real tmux sessions with 10 minute old transcripts, then `devd poll`. */
function phase(tag: string, base: string | undefined, expectFixed: boolean): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const tmuxDir = join(dir, "tmux");
  mkdirSync(tmuxDir, { recursive: true });
  // A stub `claude` stops the triage model from running a real call and records each such call.
  // `claude --version` answers, as devd runs it before it starts or resumes a session.
  const stubDir = join(dir, "stub");
  mkdirSync(stubDir, { recursive: true });
  const calls = join(dir, "claude-calls.txt");
  writeFileSync(
    join(stubDir, "claude"),
    `#!/bin/sh\n[ "$1" = "--version" ] && { echo "0.0.0 (stub)"; exit 0; }\necho call >> ${calls}\nexit 1\n`,
  );
  chmodSync(join(stubDir, "claude"), 0o755);
  seedStore(seed.home, join(dir, "scratch", "cwd"));
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    TMUX_TMPDIR: tmuxDir,
    PATH: `${stubDir}:${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    DEVD_GROOM_PLATFORM: "darwin",
  };
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  // Cleanup runs on its own short limits: an expired run deadline must not stop it.
  const stopPanes = (): void => {
    const run = (cmd: string[]): void => {
      spawnSync("timeout", ["-k", "5", "20", ...cmd], {
        env: { ...cleanEnv(), ...env },
        stdio: "ignore",
      });
    };
    for (const s of SESSIONS) {
      run(["tmux", "-L", `devd-${s.id}`, "kill-server"]);
      run(["systemctl", "--user", "stop", `devd-session-${s.id}`]);
    }
  };
  cleanup = stopPanes;
  try {
    writeTranscript(seed.scratchHome, VERIFIER.id);
    writeTranscript(seed.scratchHome, ENGINEER.id);
    if (!startPanes(env)) {
      finish("CANNOT JUDGE");
    }
    const r = sh([devd, "poll"], { env, seconds: 120 });
    say(`devd poll: exit ${r.code}${r.code === 0 ? "" : `: ${r.err.slice(0, 200)}`}`);
    const gone = unitsEnded(env);
    if (gone.length > 0) {
      say(`the unit of ${gone.join(", ")} ended before the poll ran; the run cannot judge`);
      finish("CANNOT JUDGE");
    }
    const verCount = messages(seed.home, VERIFIER);
    const engCount = messages(seed.home, ENGINEER);
    say(`messages "${ALARM}": verifier ${verCount}, Engineer ${engCount}`);
    if (!expectFixed) {
      check(verCount === 1 && engCount === 1, "the base build sends one message for each session");
      return;
    }
    check(r.code === 0, "devd poll exited 0");
    check(engCount === 1, "the Engineer has one message");
    check(verCount === 0, "the verifier has no message");
  } finally {
    stopPanes();
  }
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
  phase("installed", undefined, true);
} else {
  phase("this", undefined, true);
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/verifier-idle-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  phase("base", base, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
