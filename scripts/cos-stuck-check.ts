// Real run of devd poll: a stuck chief of staff, alone, opens one owner request.
//
// usage: bun scripts/cos-stuck-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home of a one-machine install and a chief of staff session (`em`) in a real
// tmux pane that shows a question for a person. A stand-in program for the triage model answers
// "asking" with a random reason, or "working". Real `devd poll` passes run while the pane stays
// still for more than 2 minutes. `devd owner` must then print one open request with that reason,
// and the same one after two more passes, also with unread messages. After the pane changes and the
// stand-in answers "working", `devd owner` must print no open request. With the base commit
// (--base, default: the parent of the commit that added this script) it prints none at the first step.
// No model call is made: the cost is USD 0.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It reads and writes only its scratch folder, its own tmux socket and its systemd
// user unit, which it stops at the end.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  console.error("usage: bun scripts/cos-stuck-check.ts --out DIR [--installed] [--base REV]");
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
/** One deadline for the whole run: 14 minutes, so the report is written inside 15 minutes. */
const DEADLINE = systemClock.now() + 840_000;
const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
) => {
  const left = Math.floor((DEADLINE - systemClock.now()) / 1000) - 10;
  if (left < 1) {
    say("the run passed its deadline of 15 minutes");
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

const PANE_ID = `20000000-0000-4000-8000-${randomUUID().slice(-12)}`;
const QUESTION = "Which database should I migrate: prod or staging? Waiting for the owner.";
const IDLE_WAIT_S = 130;
const REQUEST = /^need \d+ {2}card chief-of-staff /;

/** A scratch devd home of a one-machine install: no `machines` and no `hq` in its config. */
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
      cards: [],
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

/** Stores the running chief of staff session, as spawn would. */
function seedStore(home: string, root: string): Store | null {
  const opened = Store.open(join(home, "devd.db"), systemClock);
  if (!opened.ok) return null;
  mkdirSync(join(root, "em"), { recursive: true });
  opened.value.insertSession({
    session_id: PANE_ID,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: join(root, "em"),
    status: "running",
    started_at: systemClock.now(),
  });
  return opened.value;
}

/** Starts the real tmux pane under a systemd user unit, as devd reads a live session. */
function startPane(env: Record<string, string>, dir: string, text: string): boolean {
  const screen = join(dir, "screen.txt");
  writeFileSync(screen, `${text}\n`);
  const socket = `devd-${PANE_ID}`;
  const keep = `tmux -L ${socket} new-session -d -s ${socket} -x 120 -y 30 "printf '\\033[2J\\033[H'; cat ${screen}; sleep 100000" && while tmux -L ${socket} has-session -t ${socket}; do sleep 1; done`;
  const r = sh(
    [
      "systemd-run",
      "--user",
      "--collect",
      `--unit=devd-session-${PANE_ID}`,
      `--setenv=TMUX_TMPDIR=${env.TMUX_TMPDIR ?? ""}`,
      "sh",
      "-c",
      keep,
    ],
    { env },
  );
  return r.code === 0;
}

const paneText = (env: Record<string, string>): string =>
  sh(["tmux", "-L", `devd-${PANE_ID}`, "capture-pane", "-p", "-t", `devd-${PANE_ID}`], { env }).out;

/** Waits up to 20 s until the pane shows `text`. */
function paneShows(env: Record<string, string>, text: string): boolean {
  for (let i = 0; i < 20; i++) {
    if (paneText(env).includes(text)) return true;
    sh(["sleep", "1"]);
  }
  return false;
}

/** Shows new text in the pane: the pane process starts again and prints it. */
function changePane(env: Record<string, string>, dir: string, text: string): boolean {
  const screen = join(dir, "screen2.txt");
  writeFileSync(screen, `${text}\n`);
  const r = sh(
    [
      "tmux",
      "-L",
      `devd-${PANE_ID}`,
      "respawn-pane",
      "-k",
      "-t",
      `devd-${PANE_ID}`,
      `printf '\\033[2J\\033[H'; cat ${screen}; sleep 100000`,
    ],
    { env },
  );
  return r.code === 0 && paneShows(env, text);
}

/** Runs `fn` on the scratch store of `home`, then closes it. */
function withStore<T>(home: string, fn: (store: Store) => T): T {
  const opened = Store.open(join(home, "devd.db"), systemClock);
  if (!opened.ok) {
    say("cannot open the scratch store");
    return finish("FAIL");
  }
  try {
    return fn(opened.value);
  } finally {
    opened.value.close();
  }
}

/** The folder of a stand-in `claude`: `--version` answers; any other call is the triage call. */
function stubClaude(dir: string): string {
  // The prompt arrives on stdin. The answer is the document `claude --output-format json` prints,
  // with one verdict for the pane; its state and reason come from `answer-state`, `answer-reason`.
  const stubDir = join(dir, "stub");
  mkdirSync(stubDir, { recursive: true });
  const calls = join(dir, "claude-calls.txt");
  writeFileSync(
    join(stubDir, "claude"),
    `#!/bin/sh
[ "$1" = "--version" ] && { echo "0.0.0 (stub)"; exit 0; }
[ "$1" = "auth" ] && { echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; }
echo call >> ${calls}
prompt=$(cat)
id=$(printf '%s' "$prompt" | sed -n 's/^-----BEGIN PANE \\(.*\\)-----$/\\1/p' | head -n 1)
state=$(cat ${dir}/answer-state)
reason=$(cat ${dir}/answer-reason)
printf '{"is_error":false,"structured_output":{"verdicts":[{"id":"%s","state":"%s","reason":"%s"}]},"usage":{"input_tokens":1,"output_tokens":1}}\\n' "$id" "$state" "$reason"
`,
  );
  chmodSync(join(stubDir, "claude"), 0o755);
  return stubDir;
}

/** One phase: the real pane, real `devd poll` passes, and what `devd owner` prints after them. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one straight run of real steps and checks.
function phase(tag: string, base: string | undefined, expectFixed: boolean): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const tmuxDir = join(dir, "tmux");
  mkdirSync(tmuxDir, { recursive: true });
  const stubDir = stubClaude(dir);
  const reason = `needs a yes ${randomUUID().slice(0, 8)}`;
  writeFileSync(join(dir, "answer-state"), "asking");
  writeFileSync(join(dir, "answer-reason"), reason);
  const store = seedStore(seed.home, join(dir, "scratch", "cwd"));
  if (store === null) {
    say("cannot open the scratch store");
    finish("FAIL");
    return;
  }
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
  const stopPane = (): void => {
    sh(["tmux", "-L", `devd-${PANE_ID}`, "kill-server"], { env });
    sh(["systemctl", "--user", "stop", `devd-session-${PANE_ID}`], { env });
  };
  const poll = (n: number): void => {
    const r = sh([devd, "poll"], { env, seconds: 120 });
    say(`devd poll ${n}: exit ${r.code}${r.code === 0 ? "" : `: ${r.err.slice(0, 200)}`}`);
    check(r.code === 0, `devd poll ${n} exits 0`);
  };
  const owner = (...args: string[]): string => {
    const r = sh([devd, "owner", ...args], { env });
    check(r.code === 0, `devd owner ${args.join(" ")} exits 0`.replace("  ", " "));
    return r.out;
  };
  const standInCalls = (): number =>
    Number(
      sh(["wc", "-l", join(dir, "claude-calls.txt")])
        .out.trim()
        .split(" ")[0],
    ) || 0;
  const requests = (text: string): number => text.split("\n").filter((l) => REQUEST.test(l)).length;
  try {
    store.close();
    if (!(startPane(env, dir, QUESTION) && paneShows(env, QUESTION))) {
      say("the tmux pane does not show its question");
      stopPane();
      finish("CANNOT JUDGE");
    }
    poll(1);
    say(`the pane stays still for ${IDLE_WAIT_S} s`);
    sh(["sleep", String(IDLE_WAIT_S)], { seconds: IDLE_WAIT_S + 5 });
    if (sh(["systemctl", "--user", "is-active", `devd-session-${PANE_ID}`], { env }).code !== 0) {
      say("the unit of the pane ended before poll 2; the run cannot judge");
      stopPane();
      finish("CANNOT JUDGE");
    }
    poll(2);
    const first = owner();
    say(`devd owner after poll 2:\n${first}`);
    if (!expectFixed) {
      check(standInCalls() > 0, "the stand-in program answered a triage call of the base build");
      check(
        first.trim() === "no open requests",
        "the base build opens no request at the first step",
      );
      return;
    }
    check(requests(first) === 1, "devd owner prints one open request");
    check(first.includes(reason), "the request holds the reason of the stand-in");
    const id =
      first
        .split("\n")
        .find((l) => REQUEST.test(l))
        ?.split(" ")[1] ?? "";
    poll(3);
    const again = owner();
    check(
      requests(again) === 1 && again.includes(`need ${id} `),
      "a repeat pass keeps the same request",
    );
    check(owner("--count") === "1", "devd owner --count counts it once");
    check(requests(owner("--all")) === 1, "devd owner --all lists it once");
    // Unread messages for the chief of staff, then one more pass: still the one request.
    withStore(seed.home, (st) => {
      for (const text of ["status of the release?", "please review the plan"])
        st.addMessage({ kind: "session-tell", type: "message", from: "owner", to: "em", text });
    });
    poll(4);
    const kept = owner();
    check(
      requests(kept) === 1 && kept.includes(`need ${id} `) && kept.includes(reason),
      "with unread messages and one more pass, the same single request stays",
    );
    check(owner("--count") === "1", "devd owner --count still counts it once");
    // Ack every message pending for em, devd's own alarms too: a pending message stops triage.
    const acked = withStore(seed.home, (st) => {
      const ids = st.pendingMessages(["em", PANE_ID]).map((m) => m.id);
      st.ackMessages(ids, ["em", PANE_ID]);
      return ids.length;
    });
    say(`acked ${acked} pending messages of em`);
    // The pane changes and the stand-in answers "working": the request goes.
    writeFileSync(join(dir, "answer-state"), "working");
    check(changePane(env, dir, "Migrating the staging database ... 42%"), "the pane changed");
    poll(5);
    say(`the pane stays still for ${IDLE_WAIT_S} s`);
    sh(["sleep", String(IDLE_WAIT_S)], { seconds: IDLE_WAIT_S + 5 });
    poll(6);
    const last = owner();
    say(`devd owner after poll 6:\n${last}`);
    check(requests(last) === 0, "devd owner prints no open request after a working verdict");
    check(owner("--count") === "0", "devd owner --count is 0");
    say(`calls of the stand-in program: ${standInCalls()}`);
  } finally {
    stopPane();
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
    "scripts/cos-stuck-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  phase("base", base, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
