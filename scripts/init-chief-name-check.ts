// Real run: `devd init` asks what to call the chief of staff and stores the answer.
//
// usage: bun scripts/init-chief-name-check.ts --out DIR [--installed]
//
// Default: builds the CLI of this checkout. In a scratch home, with stand-ins for the tools that
// init checks (gh, claude, systemctl, loginctl), a scratch git repo and the file tracker, it runs
// the real `devd init` in a real tmux terminal and answers each question, with `Boss` for the name.
// The real config loader then reads `chief_of_staff.display_name` from the saved file. The line that
// starts with "chief of staff: on" must hold `Boss`. A second run must ask no name question.
//
// --installed: the same, with the installed `devd`. It ends with RESULT: CANNOT JUDGE when the
// release of the installed `devd` does not hold the head commit of this checkout. It reads and
// writes only its scratch folder and its own tmux socket.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git, tmux and the built devd itself.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { systemClock } from "../src/core/clock.ts";
import { loadConfig } from "../src/core/config.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const outArg = argv.indexOf("--out") < 0 ? undefined : argv[argv.indexOf("--out") + 1];
if (outArg === undefined) {
  console.error("usage: bun scripts/init-chief-name-check.ts --out DIR [--installed]");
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
let failures = 0;
const check = (ok: boolean, what: string): boolean => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
  return ok;
};

const scratch = join(out, "scratch");
const home = join(scratch, "devd");
const userHome = join(scratch, "home");
const stand = join(scratch, "stand-in");
const repo = join(scratch, "repo");
const bin = join(out, "bin");
const socket = `devd-name-${systemClock.now()}`;
const QUESTION = "What do you want to call your chief of staff? (empty: Dave)";

const baseEnv = (): Record<string, string> => ({
  PATH: `${installed ? "" : `${bin}:`}${stand}:${process.env.PATH ?? ""}`,
  HOME: userHome,
  DEVD_HOME: home,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "",
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
});

const sh = (cmd: string[], o: { cwd?: string; plain?: boolean; seconds?: number } = {}) => {
  const r = spawnSync("timeout", ["-k", "5", String(o.seconds ?? 60), ...cmd], {
    cwd: o.cwd ?? here,
    env: o.plain === true ? process.env : baseEnv(),
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const tmux = (...args: string[]) => sh(["tmux", "-L", socket, ...args], { plain: true });

function finish(result: "PASS" | "FAIL" | "CANNOT JUDGE"): never {
  tmux("kill-server");
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
}

function seed(): void {
  for (const d of [home, userHome, stand, repo]) mkdirSync(d, { recursive: true });
  const tools: Record<string, string> = {
    gh: `if [ "$1" = "api" ]; then echo '{"permissions":{"push":true}}'; fi\nexit 0`,
    claude: `if [ "$1" = "--version" ]; then echo "2.0.0 (stand-in)"; fi\nif [ "$1" = "auth" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; fi\nexit 0`,
    "chrome-headless-shell": "exit 0",
    // The host tools that init checks, so the run does not depend on what the host has installed.
    bwrap: "exit 0",
    socat: "exit 0",
    srt: "exit 0",
    strace: "exit 0",
    systemctl: "exit 0",
    loginctl: "exit 0",
  };
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(stand, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  // The git identity that init checks lives in the scratch home, never in the real one.
  writeFileSync(join(userHome, ".gitconfig"), "[user]\n\tname = t\n\temail = t@t\n");
  const git = (...a: string[]) => sh(["git", ...a], { cwd: repo });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "git@github.com:acme/widgets.git");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start");
}

function build(): void {
  mkdirSync(bin, { recursive: true });
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    seconds: 300,
    plain: true,
  });
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
}

function installedHeld(): boolean {
  const shown = sh(["devd", "--version"]);
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = sh(["git", "-C", here, "rev-parse", "HEAD"], { plain: true }).out;
  say(`installed devd: ${version === "" ? "unknown" : version}; checkout commit: ${commit}`);
  if (version === "" || commit === "") return false;
  return (
    sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`], {
      plain: true,
    }).code === 0
  );
}

const screen = (): string => tmux("capture-pane", "-p", "-J", "-S", "-500", "-t", "init").out;

async function until(what: string, ok: () => boolean, seconds = 60): Promise<boolean> {
  const end = systemClock.now() + seconds * 1000;
  while (systemClock.now() < end) {
    if (ok()) return true;
    await systemClock.sleep(300);
  }
  say(`timed out: ${what}`);
  return false;
}

/** Runs `devd init` in a tmux terminal and answers each question; returns the whole screen and the exit code. */
async function runInit(answers: [string, string][]): Promise<{ text: string; code: string }> {
  const env = Object.entries(baseEnv())
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(" ");
  tmux("kill-server");
  const start = tmux(
    "new-session",
    "-d",
    "-s",
    "init",
    "-x",
    "200",
    "-y",
    "50",
    "-c",
    repo,
    `env ${env} devd init; echo "INIT-EXIT:$?"; sleep 300`,
  );
  check(start.code === 0, "tmux starts a terminal session");
  // Each prompt is answered once for each time it shows on the screen.
  const given = new Map<string, number>();
  const ended = (): boolean => /INIT-EXIT:\d+/.test(screen());
  const end = systemClock.now() + 120_000;
  while (!ended() && systemClock.now() < end) {
    const text = screen();
    for (const [prompt, answer] of answers) {
      const shown = text.split(prompt).length - 1;
      if (shown <= (given.get(prompt) ?? 0)) continue;
      given.set(prompt, shown);
      tmux("send-keys", "-t", "init", "-l", answer);
      tmux("send-keys", "-t", "init", "Enter");
    }
    await systemClock.sleep(300);
  }
  await until("devd init ends", () => /INIT-EXIT:\d+/.test(screen()), 90);
  const text = screen();
  const code = /INIT-EXIT:(\d+)/.exec(text)?.[1] ?? "none";
  writeFileSync(join(out, `screen-${answers.length}.txt`), `${text}\n`);
  return { text, code };
}

const cosLine = (text: string): string =>
  text.split("\n").find((l) => l.startsWith("chief of staff: on")) ?? "";

const storedName = (): string | undefined => {
  const config = loadConfig(join(home, "config.json"));
  return config.ok ? config.value.chief_of_staff?.display_name : undefined;
};

async function main(): Promise<void> {
  say(`mode: ${installed ? "installed devd" : "this checkout"}`);
  if (installed && !installedHeld()) {
    say("the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
  if (!installed) build();
  seed();
  say("--- first run");
  const first = await runInit([
    ["Tracker: linear or file?", "file"],
    ["Project", "App"],
    ["Milestone", ""],
    ["Issue id prefix", "APP"],
    [QUESTION, "Boss"],
    ["Enable linger", "n"],
  ]);
  say(`first run exit code: ${first.code}`);
  check(first.text.includes(QUESTION), "the first run asks the name question");
  check(
    storedName() === "Boss",
    `the config loader reads display_name ${JSON.stringify(storedName())}`,
  );
  check(
    cosLine(first.text).includes("Boss"),
    `the chief of staff line holds Boss: ${cosLine(first.text)}`,
  );
  say("--- second run");
  const second = await runInit([
    ["Project name", "App"],
    ["Milestone", ""],
    ["Issue id prefix", "APP"],
    ["Enable linger", "n"],
  ]);
  say(`second run exit code: ${second.code}`);
  check(
    first.code === "0" && second.code === "0",
    `both runs end with exit code 0 (${first.code}, ${second.code})`,
  );
  check(
    cosLine(second.text) !== "",
    "the second run goes through the steps after the name question",
  );
  check(!second.text.includes(QUESTION), "the second run asks no name question");
  check(storedName() === "Boss", "the name is still Boss after the second run");
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
