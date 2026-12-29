// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/plugin: a check script reads the scratch Claude config itself.
/**
 * Real run: `devd tick` answers "Yes" on the folder trust prompt of a chief of staff session.
 *
 * usage: bun scripts/trust-prompt-check.ts --out DIR [--installed] [--base REV]
 *
 * In a scratch devd home it records a chief of staff session and starts the real Claude Code in
 * a real tmux pane for it. The scratch Claude config folder holds no trusted folder and no login,
 * so the pane stops at the trust prompt. The report shows that pane. Then 3 passes of `devd tick`
 * of this checkout run. The event `tick.trust-prompt-cleared` must name the session, the scratch
 * Claude config must mark the folder as trusted, and the Claude Code process must still run. The
 * same steps with the CLI of the base commit (--base, default: the parent of the commit that added
 * this script) must leave the prompt on the pane. The script makes no model call: the triage of the
 * tick is off and Claude Code has no login. Cost: USD 0.
 *
 * --installed: the head steps with the installed `devd`. Its release tag must hold the head
 * commit of this checkout. No base run.
 *
 * The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeClock, systemClock } from "../src/core/clock.ts";
import { Store } from "../src/core/store.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/trust-prompt-check.ts --out DIR [--installed] [--base REV]");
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
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};
/** The environment of a child: no session, Claude or key variable of the caller reaches the scratch run. */
const cleanEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC|OPENAI)/.test(k)),
  );
const DEADLINE = systemClock.now() + 560_000;
const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
) => {
  const left = Math.floor((DEADLINE - systemClock.now()) / 1000) - 10;
  if (left < 1) {
    say("the run passed its deadline");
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
const sleep = (ms: number): Promise<void> => Bun.sleep(ms);
const git = (...args: string[]): string => {
  const r = sh(["git", "-C", here, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

const RUN_TAG = crypto.randomUUID().slice(-12);
const PROMPT = "Yes, I trust this folder";

type Outcome = {
  promptSeen: boolean;
  cleared: boolean;
  trusted: boolean;
  alive: boolean;
  promptLeft: boolean;
};

/** One world: a chief of staff session at the trust prompt, then 3 passes of `devd tick` of `bin`. */
async function world(label: string, bin: string): Promise<Outcome> {
  const root = join(out, label);
  const scratchHome = join(root, "home");
  const home = join(scratchHome, ".devd");
  const cfg = join(root, "claude-config");
  const work = join(root, "work");
  for (const d of [home, cfg, work]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: {},
      projects: {},
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-opus-5-5" }],
      claude_model: "worker",
      machines: { hq: { slots: 1, disk: { warning_free_gib: 1, critical_free_gib: 1 } } },
      tick: { triage: { daily_cap: 0 } },
    }),
  );
  // Onboarding done, no trusted folder, no login.
  writeFileSync(
    join(cfg, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" }),
  );
  const id = `00000000-1111-4111-8111-${RUN_TAG}`;
  const dbPath = join(home, "devd.db");
  const opened = Store.open(dbPath, new FakeClock(systemClock.now()));
  if (!opened.ok) throw new Error(`cannot open the scratch store: ${opened.error.kind}`);
  opened.value.insertSession({
    session_id: id,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${id}`,
    cwd: work,
    status: "running",
    started_at: systemClock.now(),
  });
  opened.value.close();

  // A version-manager shim finds its tool through the real HOME, so the real binary is resolved first.
  const shimmed = sh(["which", "claude"]).out;
  const viaMise = sh(["mise", "which", "claude"], { seconds: 30 });
  const claude =
    viaMise.code === 0 && viaMise.out !== "" ? viaMise.out : sh(["readlink", "-f", shimmed]).out;
  const unit = sh(
    ["systemd-run", "--user", "--collect", "--quiet", `--unit=devd-session-${id}`, "sleep", "600"],
    { seconds: 30 },
  );
  const pane = sh(
    [
      "tmux",
      "-L",
      `devd-${id}`,
      "new-session",
      "-d",
      "-s",
      `devd-${id}`,
      "-x",
      "120",
      "-y",
      "40",
      "-c",
      work,
      claude,
    ],
    { env: { CLAUDE_CONFIG_DIR: cfg, HOME: scratchHome, TERM: "xterm-256color" }, seconds: 30 },
  );
  const stop = (): void => {
    sh(["systemctl", "--user", "stop", `devd-session-${id}`], { seconds: 30 });
    sh(["tmux", "-L", `devd-${id}`, "kill-server"], { seconds: 30 });
  };
  if (unit.code !== 0 || pane.code !== 0) {
    stop();
    say(`cannot start the unit or the pane: ${unit.err} ${pane.err}`);
    return finish("CANNOT JUDGE");
  }
  const read = (): string =>
    sh(["tmux", "-L", `devd-${id}`, "capture-pane", "-p", "-t", `devd-${id}`], { seconds: 20 }).out;
  let shown = "";
  for (let i = 0; i < 40 && !shown.includes(PROMPT); i++) {
    await sleep(1000);
    shown = read();
  }
  const promptSeen = shown.includes(PROMPT);
  say(`--- ${label}: the pane before any tick ---`);
  say(
    shown
      .split("\n")
      .filter((l) => l.trim() !== "")
      .join("\n"),
  );
  const env = { DEVD_HOME: home, HOME: scratchHome, CLAUDE_CONFIG_DIR: cfg };
  for (let n = 1; n <= 3; n++) {
    const r = sh([bin, "tick"], { env, seconds: 90 });
    say(`${label}: devd tick ${n}: exit ${r.code}`);
    await sleep(2500);
  }
  const after = read();
  say(`--- ${label}: the pane after 3 passes ---`);
  say(
    after
      .split("\n")
      .filter((l) => l.trim() !== "")
      .slice(0, 12)
      .join("\n"),
  );
  const db = Store.open(dbPath, new FakeClock(systemClock.now()));
  if (!db.ok) throw new Error("cannot reopen the scratch store");
  const cleared = db.value
    .eventsOfKind("tick.trust-prompt-cleared")
    .some((e) => e.data.session === id);
  db.value.close();
  let trusted = false;
  try {
    const conf = JSON.parse(readFileSync(join(cfg, ".claude.json"), "utf8")) as {
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
    };
    trusted = conf.projects?.[work]?.hasTrustDialogAccepted === true;
  } catch {
    trusted = false;
  }
  const alive =
    sh(["tmux", "-L", `devd-${id}`, "display-message", "-p", "-t", `devd-${id}`, "#{pane_dead}"], {
      seconds: 20,
    }).out === "0";
  stop();
  return { promptSeen, cleared, trusted, alive, promptLeft: after.includes(PROMPT) };
}

let headBin: string;
if (installed) {
  const shown = sh(["devd", "--version"], { seconds: 60 });
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = git("rev-parse", "HEAD");
  say(`installed version: ${version || "(unreadable)"}; head commit ${commit}`);
  const held =
    version !== "" &&
    sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`]).code ===
      0;
  if (!held) {
    say("the release of the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
  headBin = "devd";
} else {
  mkdirSync(join(out, "bin"), { recursive: true });
  headBin = join(out, "bin", "devd-head");
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), headBin], { seconds: 300 });
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
}
say(`head commit ${git("rev-parse", "HEAD")}`);
const head = await world("head", headBin);
check(head.promptSeen, "head: the real pane shows the trust prompt before the first tick");
check(head.cleared, "head: the event tick.trust-prompt-cleared names the session");
check(head.trusted, "head: the scratch Claude config marks the folder as trusted");
check(head.alive, "head: the Claude Code process still runs");
check(!head.promptLeft, "head: the prompt is off the pane");

if (!installed) {
  const added = git("log", "--diff-filter=A", "--format=%H", "--", "scripts/trust-prompt-check.ts")
    .split("\n")
    .at(-1);
  const baseRev = flag("--base") ?? git("rev-parse", `${added || "HEAD"}^`);
  say(`base commit ${baseRev}`);
  const src = join(out, "base-src");
  mkdirSync(src, { recursive: true });
  const tar = sh(["bash", "-c", `git -C '${here}' archive '${baseRev}' | tar -x -C '${src}'`]);
  if (tar.code !== 0 || !existsSync(src)) {
    say(`cannot export the base commit: ${tar.err}`);
    finish("FAIL");
  }
  symlinkSync(join(here, "node_modules"), join(src, "node_modules"));
  const baseBin = join(out, "bin", "devd-base");
  const built = sh(["bash", join(src, "scripts", "build-binary.sh"), baseBin], {
    cwd: src,
    seconds: 300,
  });
  if (built.code !== 0) {
    say(`cannot build the base CLI: ${built.err.slice(0, 300)}`);
    finish("FAIL");
  }
  const base = await world("base", baseBin);
  check(base.promptSeen, "base: the real pane shows the trust prompt before the first tick");
  check(base.promptLeft, "base: the prompt is still on the pane after 3 passes");
  check(!base.cleared, "base: no tick.trust-prompt-cleared event");
}
finish(failures === 0 ? "PASS" : "FAIL");
