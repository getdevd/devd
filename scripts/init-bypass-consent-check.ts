// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Real run: `devd init` asks once for bypass permissions mode, and the chief of staff then
 * starts without the Claude warning screen.
 *
 * usage: bun scripts/init-bypass-consent-check.ts --out DIR [--installed]
 *
 * Makes a scratch home, a scratch Claude config folder (onboarding done, the session folders
 * trusted, no setting that accepts the mode) and a scratch git repository. The real Claude Code
 * runs, with no login in the scratch folder, so no model is called. The script stops the session
 * as soon as the input line shows. It does not measure the cost, and the cost is not part of the
 * result.
 *   1. `devd init` in a terminal, answer yes, then the file tracker questions. The config holds
 *      the yes.
 *   2. The script removes the yes from the config only. `devd poll` starts the chief of staff
 *      through its normal start path; its terminal shows the warning screen.
 *   3. The script stops that session. `devd init` runs again and gets the answer yes.
 *      `devd poll` starts the session again; its terminal shows the input line of Claude and
 *      no warning screen. The script stops the session.
 *
 * --installed: the same steps with the installed `devd`. It ends with RESULT: CANNOT JUDGE
 * when the release of the installed `devd` does not hold the head commit of this checkout.
 *
 * The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const outArg = argv.indexOf("--out") < 0 ? undefined : argv[argv.indexOf("--out") + 1];
if (outArg === undefined) {
  console.error("usage: bun scripts/init-bypass-consent-check.ts --out DIR [--installed]");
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
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sockets: string[] = [];
const killServer = (socket: string): void => {
  spawnSync("tmux", ["-L", socket, "kill-server"], { timeout: 15_000 });
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  for (const s of sockets) killServer(s);
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};

type Out = { status: number; stdout: string; stderr: string };
const sh = (
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
): Out => {
  const r = spawnSync("timeout", ["-k", "10", String(o.seconds ?? 120), cmd, ...args], {
    cwd: o.cwd ?? here,
    ...(o.env === undefined ? {} : { env: o.env }),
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
  if (r.status !== 0) {
    say(`${what} failed (${r.status}): ${(r.stderr || r.stdout).slice(0, 300)}`);
    return finish("FAIL");
  }
  return r.stdout;
};

/** True when the file prints a Claude Code version: a mise link or shim does not. */
function isClaudeCode(file: string): boolean {
  const r = sh(file, ["--version"], {
    env: { ...(process.env as Record<string, string>), MISE_YES: "1" },
    seconds: 30,
  });
  return r.status === 0 && r.stdout.includes("Claude Code");
}

/** The real Claude Code binary, or null. A version manager link or shim never starts it. */
function realClaude(): string | null {
  const found = Bun.which("claude");
  if (found === null) return null;
  const candidates = [realpathSync(found)];
  const which = sh("mise", ["which", "claude"], { seconds: 30 });
  if (which.status === 0 && which.stdout !== "") candidates.push(realpathSync(which.stdout));
  return candidates.find(isClaudeCode) ?? null;
}

/** The folder of the node that holds this Claude Code, so no shim is needed to start it. */
function nodeBinOf(claudeReal: string): string {
  const root = claudeReal.split("/lib/node_modules/")[0] ?? claudeReal;
  return root !== claudeReal && existsSync(join(root, "bin", "node"))
    ? `${join(root, "bin")}:`
    : "";
}

function build(): string {
  if (installed) return Bun.which("devd") ?? "devd";
  const binary = join(out, "devd-this");
  const r = sh(process.execPath, ["build", "--compile", "src/cli/main.ts", "--outfile", binary], {
    seconds: 300,
  });
  if (r.status !== 0) {
    say(`cannot build the CLI: ${r.stderr.slice(0, 300)}`);
    return finish("FAIL");
  }
  return binary;
}

function held(): { version: string; commit: string; held: boolean } {
  const shown = sh("devd", ["--version"], { seconds: 60 });
  const version = shown.status === 0 ? (shown.stdout.split(/\s+/)[0] ?? "") : "";
  const commit = sh("git", ["rev-parse", "HEAD"]).stdout;
  if (version === "" || commit === "") return { version, commit, held: false };
  const ok =
    sh("git", ["merge-base", "--is-ancestor", commit, `refs/tags/v${version}`]).status === 0;
  return { version, commit, held: ok };
}

const root = join(out, "scratch");
const home = join(root, "home");
const dh = join(home, ".devd");
const bin = join(dh, "bin");
const repo = join(root, "repo");
const claudeDir = join(root, "claude-config");
let env: Record<string, string> = {};

function setup(devd: string, claudeReal: string): void {
  for (const d of [bin, repo, claudeDir, join(dh, "sessions", "em")])
    mkdirSync(d, { recursive: true });
  symlinkSync(realpathSync(devd), join(bin, "devd"));
  symlinkSync(claudeReal, join(bin, "claude"));
  const git = (args: string[]) => must(sh("git", args, { cwd: repo, env }), `git ${args[0]}`);
  const gitConfig = join(root, "gitconfig");
  writeFileSync(gitConfig, "[user]\n\tname = check\n\temail = check@example.com\n");
  env = {
    ...(Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)),
    ) as Record<string, string>),
    HOME: home,
    DEVD_HOME: dh,
    CLAUDE_CONFIG_DIR: claudeDir,
    GIT_CONFIG_GLOBAL: gitConfig,
    PATH: `${bin}:${nodeBinOf(claudeReal)}${process.env.PATH ?? "/usr/bin:/bin"}`,
    MISE_YES: "1",
    MISE_TRUSTED_CONFIG_PATHS: home,
    TZ: "UTC",
    LANG: "C.UTF-8",
  };
  git(["init", "-q"]);
  git(["remote", "add", "origin", "git@github.com:acme/widgets.git"]);
  git(["commit", "-q", "--allow-empty", "-m", "first"]);
  // Onboarding is done and the folders are trusted. Nothing here accepts bypass permissions mode.
  const trusted = Object.fromEntries(
    [repo, join(dh, "sessions", "em")].map((d) => [d, { hasTrustDialogAccepted: true }]),
  );
  writeFileSync(
    join(claudeDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, projects: trusted }),
  );
}

/** The screen of a tmux pane with its history; empty when there is no pane. */
function screen(socket: string, target: string): string {
  const r = spawnSync("tmux", ["-L", socket, "capture-pane", "-p", "-S", "-", "-t", target], {
    encoding: "utf8",
    timeout: 15_000,
  });
  return r.status === 0 ? (r.stdout ?? "") : "";
}

const count = (text: string, part: string): number => text.split(part).length - 1;

/** Runs `devd init` in a terminal; answers each question when it shows. Returns the exit code. */
async function initInTerminal(tag: string, answers: Record<string, string>): Promise<number> {
  const socket = `initchk-${process.pid}-${tag}`;
  sockets.push(socket);
  const sent: Record<string, number> = {};
  const exports = ["HOME", "DEVD_HOME", "CLAUDE_CONFIG_DIR", "GIT_CONFIG_GLOBAL", "PATH"]
    .map((k) => `${k}='${env[k]}'`)
    .join(" ");
  spawnSync(
    "tmux",
    [
      "-L",
      socket,
      "new-session",
      "-d",
      "-s",
      "chk",
      "-x",
      "160",
      "-y",
      "50",
      "-c",
      repo,
      `env ${exports} devd init; echo EXIT=$?; sleep 300`,
    ],
    { timeout: 15_000 },
  );
  let text = "";
  for (let i = 0; i < 400; i++) {
    await sleep(500);
    text = screen(socket, "chk");
    for (const [prompt, answer] of Object.entries(answers)) {
      if (count(text, prompt) > (sent[prompt] ?? 0)) {
        sent[prompt] = count(text, prompt);
        spawnSync("tmux", ["-L", socket, "send-keys", "-t", "chk", "-l", answer], {
          timeout: 15_000,
        });
        spawnSync("tmux", ["-L", socket, "send-keys", "-t", "chk", "Enter"], { timeout: 15_000 });
      }
    }
    if (/EXIT=\d+/.test(text)) break;
  }
  writeFileSync(join(out, `init-${tag}.txt`), text);
  killServer(socket);
  const code = /EXIT=(\d+)/.exec(text)?.[1];
  return code === undefined ? -1 : Number(code);
}

const readConfig = (): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dh, "config.json"), "utf8"));

/** Runs `fn` on the scratch store. A running devd may hold its lock, so this waits and retries. */
function withStore<T>(fn: (db: Database) => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      const db = new Database(join(dh, "devd.db"));
      try {
        db.run("PRAGMA busy_timeout = 15000");
        return fn(db);
      } finally {
        db.close();
      }
    } catch (e) {
      if (attempt >= 8) throw e;
      Bun.sleepSync(2000);
    }
  }
}

const chiefIds = (): string[] =>
  withStore((db) =>
    db
      .query<{ session_id: string }, []>(
        "SELECT session_id FROM sessions WHERE role = 'em' ORDER BY started_at",
      )
      .all()
      .map((r) => r.session_id),
  );

const WARNING = "WARNING: Claude Code running in Bypass Permissions mode";
const INPUT = "bypass permissions on";

/** Runs `devd poll`, then reads the screen of the new chief of staff session until it settles. */
async function pollAndRead(tag: string, before: string[]) {
  const polled = sh(join(bin, "devd"), ["poll"], { cwd: repo, env, seconds: 100 });
  say(
    `devd poll (${tag}): exit ${polled.status}: ${(polled.stderr || polled.stdout).slice(0, 200)}`,
  );
  const id = chiefIds().find((s) => !before.includes(s));
  if (id === undefined) return { id: "", text: "", warning: false, input: false };
  const socket = `devd-${id}`;
  sockets.push(socket);
  let text = "";
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    text = screen(socket, socket);
    if (text.includes(WARNING) || text.includes(INPUT)) break;
  }
  writeFileSync(join(out, `pane-${tag}.txt`), text);
  const shown = text.split("\n").filter((l) => l.trim() !== "");
  say(`pane screen (${tag}):\n${shown.slice(0, 8).join("\n")}`);
  return { id, text, warning: text.includes(WARNING), input: text.includes(INPUT) };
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
  }
  const claudeReal = realClaude();
  if (claudeReal === null) {
    say("no real Claude Code binary found behind the claude on the path");
    return finish("CANNOT JUDGE");
  }
  setup(build(), claudeReal);
  say(`claude ${sh(claudeReal, ["--version"]).stdout} (${claudeReal})`);
  say(`devd ${sh(join(bin, "devd"), ["--version"], { env }).stdout}`);

  say("--- step 1: devd init with the answer yes");
  const first = await initInTerminal("one", {
    "Do you agree?": "yes",
    "Tracker: linear or file?": "file",
    "Project name": "App",
    "Milestone name": "",
    "Issue id prefix": "APP",
    "call your chief of staff": "",
  });
  say(`devd init exit ${first} (a later step may fail on this scratch machine; see init-one.txt)`);
  check(readConfig().claude_bypass_accepted === true, "after yes the config holds the yes");

  say("--- step 2: without a stored yes");
  const { claude_bypass_accepted: _dropped, ...kept } = readConfig();
  writeFileSync(join(dh, "config.json"), JSON.stringify(kept));
  const a = await pollAndRead("without-yes", []);
  check(a.id !== "", "devd poll starts the chief of staff");
  check(a.warning, "the terminal shows the bypass permissions warning screen");
  if (a.id !== "") killServer(`devd-${a.id}`);
  sh(join(bin, "devd"), ["stop", "em"], { cwd: repo, env });
  // The stopped session has no conversation to resume (nobody got past the warning screen):
  // the script drops its row in the scratch store, so the next poll starts a new session.
  withStore((db) => db.run("DELETE FROM sessions WHERE role = 'em'"));

  say("--- step 3: devd init with the answer yes, then devd poll");
  const second = await initInTerminal("two", {
    "Do you agree?": "yes",
    "Project name": "App",
    "Milestone name": "",
    "call your chief of staff": "",
  });
  say(`devd init exit ${second} (see init-two.txt)`);
  check(readConfig().claude_bypass_accepted === true, "after yes the config holds the yes again");
  const b = await pollAndRead("with-yes", []);
  check(b.id !== "", "devd poll starts the chief of staff again");
  check(!b.warning, "the terminal shows no warning screen");
  check(b.input, "the terminal shows the input line of Claude");
  // The script stops the session as soon as the input line shows.
  if (b.id !== "") killServer(`devd-${b.id}`);
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
