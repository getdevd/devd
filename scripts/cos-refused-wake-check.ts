// Real run of devd poll: a chief of staff that devd cannot wake opens one owner request.
//
// usage: bun scripts/cos-refused-wake-check.ts --out DIR [--installed]
//
// Makes a scratch devd home of a one-machine install and a chief of staff session (`em`) in a real
// tmux pane whose input box holds typed text. The scratch store holds an ask to the tech lead of
// the project that is 16 minutes old. After real `devd poll` passes, `devd owner` must print one
// open request that says the chief of staff is stuck and why, and the same one after two more
// passes. When the input box is empty, the next passes type `audit loop` into the pane and `devd
// owner` prints no open request. No model call is made: the cost is USD 0.
//
// --installed: the same steps with the installed `devd` only. It ends with RESULT: CANNOT JUDGE
// when the release of the installed `devd` does not hold the head commit of this checkout. It
// reads and writes only its scratch folder, its own tmux socket and its systemd user unit.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeClock, systemClock } from "../src/core/clock.ts";
import { loadConfig } from "../src/core/config.ts";
import { Store } from "../src/core/store.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error("usage: bun scripts/cos-refused-wake-check.ts --out DIR [--installed]");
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

/** Builds the CLI of this tree into `dir/bin`. */
function build(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    seconds: 300,
  });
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
const DRAFT = "half written note";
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
      operator: { enabled: true },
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

/** Stores an ask to the tech lead of the project that is 16 minutes old. */
function seedAsk(home: string): void {
  const clock = new FakeClock(systemClock.now() - 16 * 60_000);
  const config = loadConfig(join(home, "config.json"));
  const opened = config.ok ? Store.openIn(home, config.value, clock) : config;
  if (!opened.ok) {
    say("cannot open the scratch store");
    finish("FAIL");
    return;
  }
  opened.value.addMessage({
    kind: "session-tell",
    type: "ask",
    from: "eng:CHK-1",
    to: "tl:proj",
    text: "which database should I migrate?",
  });
  opened.value.close();
}

/**
 * Starts the real tmux pane under a systemd user unit. A small shell program draws the input box
 * of a Claude pane with `text` in it, and logs each line that is typed and sent into `typed.txt`.
 */
function startPane(env: Record<string, string>, dir: string, text: string): boolean {
  const prog = join(dir, "box.sh");
  writeFileSync(
    prog,
    `#!/bin/bash
rule=$(printf '─%.0s' $(seq 1 100))
while true; do
  printf '\\033[2J\\033[H%s\\n❯ %s\\n%s\\n\\033[2A\\033[%dG' "$rule" "$1" "$rule" $((\${#1} + 3))
  IFS= read -r line
  echo "$1$line" >> ${join(dir, "typed.txt")}
  set -- ""
done
`,
  );
  chmodSync(prog, 0o755);
  const socket = `devd-${PANE_ID}`;
  const keep = `tmux -L ${socket} new-session -d -s ${socket} -x 120 -y 30 "${prog} '${text}'" && while tmux -L ${socket} has-session -t ${socket}; do sleep 1; done`;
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

/** Waits up to 20 s until the pane shows the prompt mark and no draft. */
function paneEmptyBox(env: Record<string, string>): boolean {
  for (let i = 0; i < 20; i++) {
    const text = paneText(env);
    if (text.includes("❯") && !text.includes(DRAFT)) return true;
    sh(["sleep", "1"]);
  }
  return false;
}

/** Restarts the pane program with `text` in the box (empty: no draft). */
function changePane(env: Record<string, string>, dir: string, text: string): boolean {
  const r = sh(
    [
      "tmux",
      "-L",
      `devd-${PANE_ID}`,
      "respawn-pane",
      "-k",
      "-t",
      `devd-${PANE_ID}`,
      `${join(dir, "box.sh")} '${text}'`,
    ],
    { env },
  );
  return r.code === 0;
}

/** The folder of a stand-in `claude`: it answers `--version` and `auth` only; no model is called. */
function stubClaude(dir: string): string {
  const stubDir = join(dir, "stub");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, "claude"),
    `#!/bin/sh
[ "$1" = "--version" ] && { echo "0.0.0 (stub)"; exit 0; }
[ "$1" = "auth" ] && { echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; }
echo '{"is_error":false,"structured_output":{"verdicts":[]},"usage":{"input_tokens":1,"output_tokens":1}}'
`,
  );
  chmodSync(join(stubDir, "claude"), 0o755);
  return stubDir;
}

/** The real pane, real `devd poll` passes, and what `devd owner` prints after them. */
function phase(tag: string): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const tmuxDir = join(dir, "tmux");
  mkdirSync(tmuxDir, { recursive: true });
  const stubDir = stubClaude(dir);
  const store = seedStore(seed.home, join(dir, "scratch", "cwd"));
  if (store === null) {
    say("cannot open the scratch store");
    finish("FAIL");
    return;
  }
  store.close();
  seedAsk(seed.home);
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    TMUX_TMPDIR: tmuxDir,
    PATH: `${stubDir}:${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    DEVD_GROOM_PLATFORM: "darwin",
  };
  say(`--- phase ${tag}: devd ${installed ? "(installed)" : "(this tree)"}`);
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
  const requests = (text: string): number => text.split("\n").filter((l) => REQUEST.test(l)).length;
  const typedLines = (): string => {
    try {
      return readFileSync(join(dir, "typed.txt"), "utf8");
    } catch {
      return "";
    }
  };
  try {
    if (!(startPane(env, dir, DRAFT) && paneShows(env, DRAFT))) {
      say("the tmux pane does not show its draft");
      stopPane();
      finish("CANNOT JUDGE");
    }
    poll(1);
    poll(2);
    const first = owner();
    say(`devd owner after poll 2:\n${first}`);
    check(requests(first) === 1, "devd owner prints one open request");
    check(/chief of staff is stuck/.test(first), "the request says the chief of staff is stuck");
    check(/draft/.test(first), "the request says why: the input box holds a draft");
    const id =
      first
        .split("\n")
        .find((l) => REQUEST.test(l))
        ?.split(" ")[1] ?? "";
    poll(3);
    poll(4);
    const again = owner();
    check(
      requests(again) === 1 && again.includes(`need ${id} `),
      "two more passes keep the same one request",
    );
    check(typedLines() === "", "no line was typed into the pane while the box held the draft");
    // The box is empty: the next pass types `audit loop` and the request goes.
    check(changePane(env, dir, ""), "the pane was restarted with an empty box");
    check(paneEmptyBox(env), "the pane shows an empty box: the prompt mark without the draft");
    poll(5);
    poll(6);
    check(typedLines().includes("audit loop"), "the pane received `audit loop`");
    const last = owner();
    say(`devd owner after poll 6:\n${last}`);
    check(requests(last) === 0, "devd owner prints no open request after the wake was typed");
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
  phase("installed");
} else {
  phase("this");
}
finish(failures.length === 0 ? "PASS" : "FAIL");
