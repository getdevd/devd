// Real run of two overlapping `devd poll` processes against a real tmux manager pane.
//
// usage: bun scripts/poll-overlap-check.ts --out DIR [--pin-hq] [--free-gib N]
//
// Makes a scratch devd home on a private tmpfs with N GiB (default 8: under the 15 GiB line at
// which the tick pauses), and a manager session (`em`) in a real tmux pane that is busy at first.
// The store holds 8 asks and one cap notice, all old enough to be due. Two real `devd poll`
// processes run at the same time (the test poll lock is off, so both reach the tick). While the
// pane is busy nothing may be typed. The pane then turns idle and two more overlapping polls run:
// the pointer must be typed once, and the poll's reminders must not be stored twice.
//
// --pin-hq puts `disk.critical_free_gib: 1` in the hq machine of the config, as the integration
// test does. Without it, the tick of each poll pauses for disk space on the small tmpfs and
// delivers nothing: that is the failure this check shows. No model call is made: the cost is USD 0.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run the built devd and tmux itself.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  console.error("usage: bun scripts/poll-overlap-check.ts --out DIR [--pin-hq] [--free-gib N]");
  process.exit(2);
}
const outDir: string = out;
const pinHq = argv.includes("--pin-hq");
const freeGib = Number(flag("--free-gib") ?? "8");
const inner = argv.includes("--inner");

// Re-run inside a private mount namespace with a small tmpfs as the scratch folder.
if (!inner) {
  mkdirSync(outDir, { recursive: true });
  // A short path: a tmux socket path may not pass about 100 characters.
  const small = mkdtempSync("/tmp/p-");
  // The pane runs under the user's systemd, outside this namespace: its files stay on the real disk.
  const work = mkdtempSync("/tmp/w-");
  const r = spawnSync(
    "unshare",
    [
      "-Urm",
      "sh",
      "-c",
      'mount -t tmpfs -o size="$1" tmpfs "$2" && shift 2 && exec "$@"',
      "sh",
      `${freeGib}g`,
      small,
      process.execPath,
      import.meta.path,
      ...argv,
      "--inner",
      "--small",
      small,
      "--work",
      work,
      "--uid",
      String(process.getuid?.() ?? 1000),
    ],
    { stdio: "inherit" },
  );
  rmSync(small, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  process.exit(r.status ?? 2);
}

const small = flag("--small") ?? "";
const work = flag("--work") ?? "";
const realUid = flag("--uid") ?? "1000";
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(
    join(outDir, `report-${pinHq ? "pinned" : "unpinned"}.txt`),
    `${lines.join("\n")}\n`,
  );
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const cleanEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)),
  );
const sh = (cmd: string[], o: { env?: Record<string, string>; seconds?: number } = {}) => {
  const r = spawnSync("timeout", ["-k", "10", String(o.seconds ?? 120), ...cmd], {
    cwd: here,
    env: { ...cleanEnv(), ...o.env },
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};

const PANE_ID = `20000000-0000-4000-8000-${randomUUID().slice(-12)}`;
const ASKS = 8;
const POINTER = /devd: new messages/;

function seedHome(root: string): { home: string; scratchHome: string } {
  const scratchHome = join(root, "home");
  const home = join(scratchHome, ".devd");
  mkdirSync(home, { recursive: true });
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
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
      projects: [{ id: "pp1", name: "proj" }],
      cards: [],
    }),
  );
  const states = {
    backlog: "Backlog",
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
  };
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: { local: { kind: "file", file: tracker, states } },
      projects: { proj: { repo, connection: "local", teams: ["CHK"] } },
      machines: { hq: pinHq ? { slots: 4, disk: { critical_free_gib: 1 } } : { slots: 4 } },
      pane_check_daily_cap: 0,
      tick: { triage: { daily_cap: 0 } },
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-opus-5-5" }],
      claude_model: "worker",
    }),
  );
  writeFileSync(join(home, "decisions.md"), "# Decisions\nUse bun.\n");
  return { home, scratchHome };
}

/** Stores the manager session, 8 due asks and one cap notice, all 16 minutes old. */
function seedStore(home: string, root: string): boolean {
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return false;
  const old = new FakeClock(systemClock.now() - 16 * 60_000);
  const opened = Store.openIn(home, config.value, old);
  if (!opened.ok) return false;
  const store = opened.value;
  mkdirSync(join(root, "em"), { recursive: true });
  store.insertSession({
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
    started_at: old.now(),
  });
  for (let i = 0; i < ASKS; i++)
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: `tl:p${i}`,
      to: "em",
      text: "same question",
    });
  const notice = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "em",
    text: "cap notice",
  });
  store.appendEvent("spec.cap-noticed", { card: "A-1", message: notice, to: "em" });
  store.setIdleSince(PANE_ID, systemClock.now());
  store.close();
  return true;
}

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

/** The pane program: `busy` shows a streaming footer, `idle` an empty input box; it logs each sent line. */
function writePane(dir: string): string {
  const prog = join(dir, "pane.sh");
  writeFileSync(
    prog,
    `#!/bin/bash
mode=$1
rule=$(printf '─%.0s' $(seq 1 100))
if [ "$mode" = busy ]; then footer="  ⏸ manual mode on · esc to interrupt"; else footer="  ⏸ manual mode on · ? for shortcuts"; fi
printf '\\033[2J\\033[H%s\\n%s\\n❯ \\n%s\\n%s\\n\\033[3A\\033[3G' "  working on the answer" "$rule" "$rule" "$footer"
while true; do
  IFS= read -r line
  echo "$line" >> ${join(work, "typed.txt")}
  printf '\\033[2J\\033[H%s\\n%s\\n❯ \\n%s\\n%s\\n' "  working on the answer" "$rule" "$rule" "  ⏸ manual mode on · esc to interrupt"
done
`,
  );
  chmodSync(prog, 0o755);
  return prog;
}

const tmuxSh = (env: Record<string, string>, ...args: string[]) =>
  sh(["tmux", "-L", `devd-${PANE_ID}`, ...args], { env });
const paneText = (env: Record<string, string>): string =>
  tmuxSh(env, "capture-pane", "-p", "-t", `devd-${PANE_ID}`).out;

/** The longest one poll may run before it is killed with its process group. */
const POLL_DEADLINE_MS = 90_000;

/** One timed `devd poll` process; resolves with its start and end epoch ms, exit code and stderr. */
function timedPoll(devd: string, env: Record<string, string>) {
  return new Promise<{ start: number; end: number; code: number; err: string }>((done) => {
    const start = systemClock.now();
    const child = spawn(devd, ["poll"], {
      cwd: here,
      detached: true,
      env: { ...cleanEnv(), ...env, DEVD_TEST_POLL_LOCK: "off" },
    });
    let err = "";
    let late = false;
    child.stderr.on("data", (d) => {
      err += d;
    });
    const cancel = systemClock.timer(POLL_DEADLINE_MS, () => {
      late = true;
      // The group, so a child of the poll does not outlive it.
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group has ended.
      }
    });
    child.on("close", (code) => {
      cancel();
      done({
        start,
        end: systemClock.now(),
        code: late ? 124 : (code ?? 1),
        err: late ? `${err}the poll passed its deadline of ${POLL_DEADLINE_MS} ms\n` : err,
      });
    });
  });
}

/** Waits up to 30 s until the pane shows `text`; false when it never does. */
function paneShows(env: Record<string, string>, text: string): boolean {
  for (let i = 0; i < 60; i++) {
    if (paneText(env).includes(text)) return true;
    sh(["sleep", "0.5"]);
  }
  return false;
}

async function overlapped(tag: string, devd: string, env: Record<string, string>) {
  const runs = await Promise.all([timedPoll(devd, env), timedPoll(devd, env)]);
  const overlap = Math.min(...runs.map((r) => r.end)) - Math.max(...runs.map((r) => r.start));
  runs.forEach((r, i) => {
    say(
      `${tag} poll ${i}: start ${new Date(r.start).toISOString()} end ${new Date(r.end).toISOString()} exit ${r.code}`,
    );
    for (const l of r.err.split("\n").filter((x) => x !== "")) say(`${tag} poll ${i} stderr: ${l}`);
  });
  say(`${tag}: the two processes ran at once for ${overlap} ms`);
  check(overlap > 0, `${tag}: the two poll processes overlapped`);
  check(
    runs.every((r) => r.code === 0),
    `${tag}: both polls exit 0`,
  );
  return runs;
}

async function main(): Promise<void> {
  const dir = join(small, "run");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const free = sh(["df", "-BM", "--output=avail", dir]).out.split("\n").pop()?.trim();
  say(`scratch folder free space: ${free}; hq disk pin: ${pinHq ? "critical_free_gib 1" : "none"}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const built = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    seconds: 300,
  });
  if (built.code !== 0) {
    say(`cannot build the CLI: ${built.err.slice(0, 300)}`);
    finish("FAIL");
  }
  const devd = join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const tmuxDir = join(work, "tmux");
  // Inside the namespace the user is uid 0, so tmux looks in tmux-0: it is the folder of the real uid.
  mkdirSync(join(tmuxDir, `tmux-${realUid}`), { recursive: true, mode: 0o700 });
  mkdirSync(join(tmuxDir, "tmux-0"), { mode: 0o700 });
  const bound = sh(["mount", "--bind", join(tmuxDir, `tmux-${realUid}`), join(tmuxDir, "tmux-0")]);
  if (bound.code !== 0) {
    say(`cannot bind the tmux socket folder: ${bound.err}`);
    finish("CANNOT JUDGE");
  }
  if (!seedStore(seed.home, join(dir, "scratch", "cwd"))) {
    say("cannot seed the scratch store");
    finish("FAIL");
  }
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    TMUX_TMPDIR: tmuxDir,
    PATH: `${stubClaude(work)}:${bin}:${process.env.PATH ?? ""}`,
    DEVD_GROOM_PLATFORM: "darwin",
  };
  const prog = writePane(work);
  const socket = `devd-${PANE_ID}`;
  // The runner reads a session as running from its systemd user unit, as for a real session.
  const keep = `tmux -L ${socket} new-session -d -s ${socket} -x 120 -y 30 "${prog} busy" && while tmux -L ${socket} has-session -t ${socket}; do sleep 1; done`;
  const started = sh(
    [
      "systemd-run",
      "--user",
      "--collect",
      `--unit=devd-session-${PANE_ID}`,
      `--setenv=TMUX_TMPDIR=${tmuxDir}`,
      "sh",
      "-c",
      keep,
    ],
    { env },
  );
  if (started.code !== 0) {
    say(`cannot start the tmux pane: ${started.err}`);
    finish("CANNOT JUDGE");
  }
  const typed = (): string => {
    try {
      return readFileSync(join(work, "typed.txt"), "utf8");
    } catch {
      return "";
    }
  };
  let stopped: "FAIL" | "CANNOT JUDGE" | null = null;
  try {
    if (!paneShows(env, "esc to interrupt")) {
      say(`the pane never showed the busy footer:\n${paneText(env)}`);
      stopped = "CANNOT JUDGE";
      return;
    }
    say(`pane while busy:\n${paneText(env)}`);
    await overlapped("busy", devd, env);
    check(!POINTER.test(typed()), "busy: nothing was typed into the busy pane");
    say("--- the pane turns idle");
    tmuxSh(env, "respawn-pane", "-k", "-t", socket, `${prog} idle`);
    if (!paneShows(env, "? for shortcuts")) {
      say(`the pane never showed the idle footer:\n${paneText(env)}`);
      stopped = "CANNOT JUDGE";
      return;
    }
    say(`pane while idle:\n${paneText(env)}`);
    await overlapped("idle", devd, env);
    const sent = typed();
    say(`lines sent to the pane: ${JSON.stringify(sent)}`);
    const count = sent.split("\n").filter((l) => POINTER.test(l)).length;
    check(count >= 1, `idle: a pointer was typed and sent into the pane (${count} line)`);
    const config = loadConfig(join(seed.home, "config.json"));
    const opened = config.ok ? Store.openIn(seed.home, config.value, systemClock) : config;
    if (!opened.ok) {
      say("cannot read the scratch store");
      stopped = "FAIL";
      return;
    }
    const store = opened.value;
    const reminders = store
      .messagesOf(["em"])
      .filter((m) => m.from_addr === "poll" && m.message_kind !== "login-missing");
    say(
      `reminders stored at em: ${reminders.length}; cap-reminded events: ${store.eventsOfKind("spec.cap-reminded").length}`,
    );
    check(reminders.length === 2, "the two polls stored one digest and one cap reminder, no more");
    check(store.eventsOfKind("spec.cap-reminded").length === 1, "one cap reminder event");
    store.close();
  } finally {
    tmuxSh(env, "kill-server");
    sh(["systemctl", "--user", "stop", `devd-session-${PANE_ID}`], { env });
    // After the cleanup: finish() ends the process.
    if (stopped !== null) finish(stopped);
  }
}

await main();
finish(failures.length === 0 ? "PASS" : "FAIL");
