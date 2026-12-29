// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Real run: a session start on macOS trusts the session folder before the launch.
 *
 * usage: bun scripts/mac-trust-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch devd home and a scratch Claude config folder that has no trusted folder and
 * no login. With DEVD_SESSION_PLATFORM=darwin, the real CLI starts the chief of staff with the
 * real Claude Code in a real tmux pane. The pane must show no trust prompt, and the scratch
 * config must mark the session folder as trusted. The same steps with the devd of the base
 * commit (--base, default: the parent of the commit that added this script) must show the
 * trust prompt. The run makes no model call: nobody logs in, so Claude stops at its login
 * screen. It costs USD 0.
 *
 * --installed: the head steps with the installed `devd` only, no base run. It ends with
 * RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit
 * of this checkout. It reads and writes only its scratch folder.
 *
 * The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/mac-trust-check.ts --out DIR [--installed] [--base REV]");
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
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const DEADLINE = Date.now() + 600_000;

type Res = { code: number; out: string; err: string };
const sh = (
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
): Res => {
  const left = Math.floor((DEADLINE - Date.now()) / 1000) - 5;
  const r = spawnSync(
    "timeout",
    ["-k", "5", String(Math.max(1, Math.min(o.seconds ?? 120, left))), cmd, ...args],
    {
      cwd: o.cwd ?? here,
      env: o.env ?? (process.env as Record<string, string>),
      encoding: "utf8",
      killSignal: "SIGKILL",
    },
  );
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const git = (...args: string[]): string => sh("git", ["-C", here, ...args]).out;

const TRUST_PROMPT = /trust this folder|do you trust the files/i;
/** What Claude shows once it is past the trust step, with no login. */
const PAST_TRUST = /not logged in|log ?in|sign in|select login|api key|welcome/i;

function build(dir: string, rev: string | undefined): string {
  mkdirSync(dir, { recursive: true });
  let tree = here;
  if (rev !== undefined) {
    tree = join(dir, "src");
    const added = sh("git", ["worktree", "add", "--detach", tree, rev]);
    if (added.code !== 0) {
      say(`cannot check out ${rev}: ${added.err.slice(0, 200)}`);
      return finish("FAIL");
    }
    symlinkSync(join(here, "node_modules"), join(tree, "node_modules"));
  }
  const binary = join(dir, "devd");
  const r = sh(process.execPath, ["build", "--compile", "src/cli/main.ts", "--outfile", binary], {
    cwd: tree,
    seconds: 300,
  });
  if (rev !== undefined) sh("git", ["worktree", "remove", "--force", tree]);
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    return finish("FAIL");
  }
  return binary;
}

const Projects = z.object({
  projects: z.record(z.string(), z.object({ hasTrustDialogAccepted: z.boolean().optional() })),
});
const Row = z.object({ session_id: z.string() });

/** A host with the mise tool asks to trust its config files when the shim of claude runs, and
 * that prompt hides Claude's own screens. A wrapper answers it for this run only; it runs the
 * same real claude. A ps shim makes the macOS process flag work on Linux. Returns the folder that holds the wrapper. */
function claudeWrapper(dir: string): string {
  const real = Bun.which("claude");
  const wrap = join(dir, "bin");
  mkdirSync(wrap, { recursive: true });
  if (real !== null)
    writeFileSync(
      join(wrap, "claude"),
      `#!/bin/sh\nMISE_YES=1 exec ${JSON.stringify(real)} "$@"\n`,
      {
        mode: 0o755,
      },
    );
  // devd on macOS reads processes with the BSD flag -E, which a Linux ps rejects. The shim turns
  // it into the Linux form that appends each environment, so the start check sees the session.
  const ps = Bun.which("ps");
  if (ps !== null)
    writeFileSync(
      join(wrap, "ps"),
      `#!/bin/sh\nif [ "$1" = "-E" ]; then shift; exec ${JSON.stringify(ps)} e "$@"; fi\nexec ${JSON.stringify(ps)} "$@"\n`,
      { mode: 0o755 },
    );
  return wrap;
}

/**
 * A home that holds links to everything in the real home, so tools find their setup, except
 * that `.local/bin/devd` is the devd under test: a session puts that folder first on its path.
 */
function mirrorHome(scratch: string, devd: string): void {
  const real = process.env.HOME ?? "";
  const link = (from: string, to: string, skip: string): void => {
    if (!existsSync(from)) return;
    for (const name of readdirSync(from)) {
      if (name !== skip && !existsSync(join(to, name)))
        symlinkSync(join(from, name), join(to, name));
    }
  };
  const bin = join(scratch, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  link(real, scratch, ".local");
  link(join(real, ".local"), join(scratch, ".local"), "bin");
  link(join(real, ".local", "bin"), bin, "devd");
  if (!existsSync(join(bin, "devd"))) symlinkSync(devd, join(bin, "devd"));
}

/** One start of the chief of staff. Returns what the pane showed and whether the folder is trusted. */
async function phase(
  label: string,
  devd: string,
): Promise<{ prompt: boolean; past: boolean; trusted: boolean }> {
  const dir = join(out, "scratch", label);
  const home = join(dir, "devd");
  const userHome = join(dir, "home");
  const claudeDir = join(dir, "claude-config");
  for (const d of [home, userHome, claudeDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ claude_model: "claude-haiku-5-5" }));
  // Past first-run only: the config names no project and holds no login.
  writeFileSync(
    join(claudeDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, theme: "dark", projects: {} }),
  );
  // Without this setting Claude stops at its permission warning, after the trust step.
  writeFileSync(
    join(claudeDir, "settings.json"),
    JSON.stringify({ skipDangerousModePermissionPrompt: true }),
  );
  mirrorHome(userHome, devd);
  const wrap = claudeWrapper(dir);
  const env: Record<string, string> = {
    // The devd under test comes first, as a detached call runs the devd on the path.
    PATH: `${dirname(devd)}:${wrap}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: userHome,
    DEVD_HOME: home,
    // A pane without a terminal type or a UTF-8 locale can draw nothing for Claude.
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    CLAUDE_CONFIG_DIR: claudeDir,
    DEVD_SESSION_PLATFORM: "darwin",
  };
  const spawned = sh(devd, ["spawn", "em"], { env });
  say(`${label}: spawn em exit ${spawned.code}`);
  if (spawned.code !== 0) say(`${label}: ${spawned.err.slice(0, 300)}`);
  const found = sh("bun", [
    "-e",
    `const {Database}=require("bun:sqlite");const r=new Database(${JSON.stringify(join(home, "devd.db"))},{readonly:true}).query("SELECT session_id FROM sessions ORDER BY started_at DESC LIMIT 1").get();console.log(JSON.stringify(r))`,
  ]);
  const row = Row.safeParse(found.code === 0 ? JSON.parse(found.out || "null") : null);
  let pane = "";
  let prompt = false;
  let past = false;
  if (row.success) {
    const name = `devd-${row.data.session_id}`;
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      pane = sh("tmux", ["-L", name, "capture-pane", "-p", "-t", name], { env, seconds: 15 }).out;
      prompt = TRUST_PROMPT.test(pane);
      past = PAST_TRUST.test(pane);
      if (prompt || past) break;
      await sleep(1000);
    }
    writeFileSync(join(out, `${label}-pane.txt`), `${pane}\n`);
    say(
      `${label}: pane text is ${pane.length} characters; claude processes: ${sh("pgrep", ["-c", "-f", "claude"], { env, seconds: 10 }).out}`,
    );
    sh("tmux", ["-L", name, "kill-server"], { env, seconds: 15 });
  } else {
    say(`${label}: no session row`);
  }
  const cfgPath = join(claudeDir, ".claude.json");
  const parsed = existsSync(cfgPath)
    ? Projects.safeParse(JSON.parse(readFileSync(cfgPath, "utf8")))
    : null;
  const folder = join(home, "sessions", "em");
  const trusted =
    parsed?.success === true &&
    Object.entries(parsed.data.projects).some(
      ([p, v]) => v.hasTrustDialogAccepted === true && (p === folder || p.endsWith("/sessions/em")),
    );
  say(
    `${label}: pane shows the trust prompt: ${prompt}; session folder trusted in config: ${trusted}`,
  );
  return { prompt, past, trusted };
}

function installedHeld(): boolean {
  const shown = sh("devd", ["--version"], { seconds: 60 });
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = git("rev-parse", "HEAD");
  say(`installed devd: ${version === "" ? "unknown" : version}; checkout commit: ${commit}`);
  if (version === "" || commit === "") return false;
  return (
    sh("git", ["-C", here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`]).code ===
    0
  );
}

function judgeHead(r: { prompt: boolean; past: boolean; trusted: boolean }, label: string): void {
  check(
    !r.prompt && r.past,
    `${label}: the pane has no trust prompt and shows the input box or login screen`,
  );
  check(r.trusted, `${label}: the scratch config marks the session folder as trusted`);
}

async function main(): Promise<void> {
  say(`mode: ${installed ? "installed devd" : "this checkout"}`);
  say(`claude: ${sh("claude", ["--version"]).out}`);
  if (installed) {
    if (!installedHeld()) {
      say("the release of the installed devd does not hold the head commit of this checkout");
      return finish("CANNOT JUDGE");
    }
    judgeHead(await phase("installed", Bun.which("devd") ?? "devd"), "installed");
    return finish(failures === 0 ? "PASS" : "FAIL");
  }
  judgeHead(await phase("this", build(join(out, "this-cli"), undefined)), "this checkout");
  const added = git("log", "--diff-filter=A", "--format=%H", "--", "scripts/mac-trust-check.ts")
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git("rev-parse", `${added || "HEAD"}^`);
  say(`base commit ${base}`);
  const b = await phase("base", build(join(out, "base-cli"), base));
  check(b.prompt, "base: the pane shows the trust prompt");
  check(!b.trusted, "base: the scratch config does not mark the session folder as trusted");
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
