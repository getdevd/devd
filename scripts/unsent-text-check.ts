// Real run of the audit: a dim suggested prompt in the input box is no unsent text.
//
// usage: bun scripts/unsent-text-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home and two Engineer sessions, each in a real tmux pane that shows an idle
// input box: DIM holds dim text, TYPED holds the same text not dim. `devd tick` runs, the panes
// stay still for more than 2 minutes, and it runs twice more. The store must then hold one message
// with "text is waiting unsent at the prompt" for TYPED and none for DIM. The same steps with the
// devd of the base commit (--base, default: the parent of the commit that added this script) must
// give one message for each pane.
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
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  console.error("usage: bun scripts/unsent-text-check.ts --out DIR [--installed] [--base REV]");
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
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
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

const UNSENT = "text is waiting unsent at the prompt";
const SUGGESTION = "run the review for the card";
const IDLE_WAIT_S = 130;
type Pane = { readonly id: string; readonly card: string; readonly dim: boolean };
// The ids are new for each run: the unit and the tmux socket of a session carry its id, so two
// runs at once, or a unit left by an earlier run, cannot stop each other's sessions.
const RUN = randomUUID().slice(-12);
const DIM: Pane = { id: `00000000-0000-4000-8000-${RUN}`, card: "CHK-1", dim: true };
const TYPED: Pane = { id: `10000000-0000-4000-8000-${RUN}`, card: "CHK-2", dim: false };
const SESSIONS: readonly Pane[] = [DIM, TYPED];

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
      name: `eng:${s.card}`,
      role: "engineer",
      card_id: s.card,
      project: "proj",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: join(root, s.card),
      status: "running",
      started_at: systemClock.now(),
    });
  }
  opened.value.close();
}

/** Starts a real tmux pane that shows an idle input box with `SUGGESTION`, dim or not. */
function startPane(env: Record<string, string>, dir: string, id: string, dim: boolean): boolean {
  const rule = "─".repeat(40);
  const text = dim ? `\x1b[2m${SUGGESTION}\x1b[0m` : SUGGESTION;
  const screen = join(dir, `${id}.screen`);
  writeFileSync(
    screen,
    `work done\n${rule}\n❯\u00a0${text}\n${rule}\n  ⏵⏵ bypass permissions on · ↓ to manage\n`,
  );
  const socket = `devd-${id}`;
  // devd reads a session as live when its systemd user unit is active and its tmux socket exists,
  // so the unit holds the pane open for as long as the tmux session lives.
  const keep = `tmux -L ${socket} new-session -d -s ${socket} -x 120 -y 30 "printf '\\033[2J\\033[H'; cat ${screen}; sleep 100000" && while tmux -L ${socket} has-session -t ${socket}; do sleep 1; done`;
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

/** Waits up to 20 s until the pane of a session shows its input box with the text. */
function paneShows(env: Record<string, string>, id: string): boolean {
  for (let i = 0; i < 20; i++) {
    const r = sh(["tmux", "-L", `devd-${id}`, "capture-pane", "-p", "-t", `devd-${id}`], { env });
    if (r.code === 0 && r.out.includes("❯") && r.out.includes(SUGGESTION)) return true;
    sh(["sleep", "1"]);
  }
  return false;
}

/** Starts both panes and checks each shows its box; false when one does not. */
function startPanes(env: Record<string, string>, dir: string): boolean {
  let all = true;
  for (const s of SESSIONS) {
    const shown = startPane(env, dir, s.id, s.dim) && paneShows(env, s.id);
    check(shown, `a tmux pane shows an idle box, ${s.dim ? "dim" : "typed"} text`);
    all = all && shown;
  }
  return all;
}

/** The cards of the sessions whose systemd unit is no longer active. */
const unitsEnded = (env: Record<string, string>): string[] =>
  SESSIONS.filter(
    (x) => sh(["systemctl", "--user", "is-active", `devd-session-${x.id}`], { env }).code !== 0,
  ).map((x) => x.card);

const messages = (home: string, id: string): number => {
  const name = SESSIONS.find((s) => s.id === id)?.card ?? "";
  return rows(home, "SELECT text FROM messages").filter((m) => {
    const t = String(m.text);
    return t.includes(UNSENT) && (t.includes(id) || t.includes(name));
  }).length;
};

/** One phase: two real panes, then `devd tick` before and after 2 minutes of stillness. */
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
  const stopPanes = (): void => {
    for (const s of SESSIONS) {
      sh(["tmux", "-L", `devd-${s.id}`, "kill-server"], { env });
      sh(["systemctl", "--user", "stop", `devd-session-${s.id}`], { env });
    }
  };
  try {
    if (!startPanes(env, dir)) {
      stopPanes();
      finish("CANNOT JUDGE");
    }
    let clean = 0;
    const tick = (n: number): void => {
      const r = sh([devd, "tick"], { env, seconds: 90 });
      if (r.code === 0) clean += 1;
      say(`devd tick ${n}: exit ${r.code}${r.code === 0 ? "" : `: ${r.err.slice(0, 200)}`}`);
    };
    tick(1);
    say(`the panes stay still for ${IDLE_WAIT_S} s`);
    sh(["sleep", String(IDLE_WAIT_S)], { seconds: IDLE_WAIT_S + 5 });
    const gone = unitsEnded(env);
    if (gone.length > 0) {
      say(`the unit of ${gone.join(", ")} ended before tick 2; the run cannot judge`);
      stopPanes();
      finish("CANNOT JUDGE");
    }
    tick(2);
    tick(3);
    const dimCount = messages(seed.home, DIM.id);
    const typedCount = messages(seed.home, TYPED.id);
    say(`messages "${UNSENT}": dim pane ${dimCount}, typed pane ${typedCount}`);
    if (!expectFixed) {
      check(dimCount === 1 && typedCount === 1, "the base build sends one message for each pane");
      return;
    }
    check(clean === 3, `devd tick ran 3 times and each run exited 0 (${clean})`);
    check(typedCount === 1, "the typed pane has one message");
    check(dimCount === 0, "the dim pane has no message");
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
    "scripts/unsent-text-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  phase("base", base, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
