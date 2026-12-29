// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Real run: `devd resume em` of a chief of staff that has no stored conversation.
 *
 * usage: bun scripts/cos-new-conversation-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch devd home of a one-machine install on a Mac platform
 * (`DEVD_SESSION_PLATFORM=darwin`) and a scratch Claude config folder with a trusted session
 * folder and no login. The store holds an ended chief of staff session whose conversation has no
 * transcript. The real Claude Code runs; no model is called, so the run costs USD 0.
 *   - head: `devd resume em` exits 0, and after 10 seconds a Claude Code process runs with a
 *     new conversation id (`--session-id`) in a tmux pane;
 *   - base commit (--base, default: the parent of the commit that made the macOS runner call resumeRefusal): the same
 *     command exits 1 and no Claude Code process runs.
 *
 * --installed: the head steps only, with the installed `devd`. It ends with RESULT: CANNOT JUDGE
 * when the release of the installed `devd` does not hold the head commit of this checkout.
 * It reads and writes only its scratch folder.
 *
 * The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
 */
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
  console.error(
    "usage: bun scripts/cos-new-conversation-check.ts --out DIR [--installed] [--base REV]",
  );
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
const sessions: string[] = [];
const stoppedOf = (id: string): boolean => {
  const left = spawnSync("tmux", ["-L", `devd-${id}`, "has-session", "-t", `devd-${id}`], {
    timeout: 15_000,
    encoding: "utf8",
  });
  return (
    left.status === 1 &&
    /no server running|can't find session|error connecting to .*\(No such file or directory\)/.test(
      left.stderr ?? "",
    )
  );
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  // Each tmux server of a run is stopped before the result is written; one that stays fails it.
  let final = result;
  for (const id of sessions) {
    spawnSync("tmux", ["-L", `devd-${id}`, "kill-server"], { timeout: 15_000 });
    // The server needs a moment to exit after the kill.
    let stopped = stoppedOf(id);
    for (let i = 0; i < 10 && !stopped; i++) {
      Bun.sleepSync(500);
      stopped = stoppedOf(id);
    }
    say(`${stopped ? "ok  " : "FAIL"} the pane of ${id} is stopped`);
    if (!stopped) final = "FAIL";
  }
  say(`RESULT: ${final}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(final === "PASS" ? 0 : final === "FAIL" ? 1 : 2);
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
    env:
      o.env ??
      Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)) as [
          string,
          string,
        ][],
      ),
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

/** The seed of the store, written by the Store of this tree: an ended chief of staff session. */
const SEED = `import { join } from "node:path";
const [tree, db, id, cwd] = process.argv.slice(2);
const { Store } = await import(join(tree, "src/core/store.ts"));
const { systemClock: clock } = await import(join(tree, "src/core/clock.ts"));
const o = Store.open(db, clock);
if (!o.ok) throw new Error("store");
const s = o.value;
s.insertSession({
  session_id: id, name: "em", role: "em", card_id: null, project: null, machine: "hq",
  runtime: "claude", handle: "devd-" + id, cwd, status: "running", started_at: clock.now() - 60000,
});
s.recordSessionExit(id, "stop");
s.close();
`;

/** The folder of the node that holds this Claude Code, so no shim is needed to start it. */
function nodeBinOf(claudeReal: string): string {
  const root = claudeReal.split("/lib/node_modules/")[0];
  return root !== claudeReal && existsSync(join(root, "bin", "node"))
    ? `${join(root, "bin")}:`
    : "";
}

/** True when the file prints a Claude Code version: a mise link or shim does not. */
function isClaudeCode(file: string): boolean {
  const r = sh(file, ["--version"], {
    env: { ...process.env, MISE_YES: "1" } as Record<string, string>,
    seconds: 30,
  });
  return r.status === 0 && r.stdout.includes("Claude Code");
}

/** The real Claude Code binary, or null. A version manager link or shim never starts it. */
function realClaude(found: string): string | null {
  const candidates = [realpathSync(found)];
  const which = sh("mise", ["which", "claude"], { seconds: 30 });
  if (which.status === 0 && which.stdout.trim() !== "")
    candidates.push(realpathSync(which.stdout.trim()));
  return candidates.find(isClaudeCode) ?? null;
}

/** Runs `devd resume em` in a scratch home and reads what runs afterwards. */
async function phase(tag: string, devd: string) {
  say(`--- phase ${tag}`);
  const root = join(out, tag);
  const home = join(root, "home");
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  const cwd = join(root, "session");
  const claudeDir = join(root, "claude-config");
  for (const d of [bin, cwd, join(claudeDir, "projects")]) mkdirSync(d, { recursive: true });
  const claude = Bun.which("claude");
  if (claude === null) {
    say("no claude on the path");
    return finish("CANNOT JUDGE");
  }
  symlinkSync(devd, join(bin, "devd"));
  writeFileSync(join(dh, "config.json"), JSON.stringify({ claude_model: "claude-sonnet-5-5" }));
  // The session folder is trusted and there is no login: nothing here can call a model.
  // Onboarding and the bypass warning are done, so a resume of a missing conversation ends at
  // once. Some Claude Code versions read the file from the home folder, so both hold it.
  const claudeJson = JSON.stringify({
    hasCompletedOnboarding: true,
    bypassPermissionsModeAccepted: true,
    projects: { [cwd]: { hasTrustDialogAccepted: true } },
  });
  for (const dir of [claudeDir, home]) writeFileSync(join(dir, ".claude.json"), claudeJson);
  // Newer Claude Code versions keep the answer to the bypass warning in the settings file.
  writeFileSync(
    join(claudeDir, "settings.json"),
    JSON.stringify({ skipDangerousModePermissionPrompt: true }),
  );
  const id = crypto.randomUUID();
  sessions.push(id);
  writeFileSync(join(root, "seed.ts"), SEED);
  must(sh(process.execPath, [join(root, "seed.ts"), here, join(dh, "devd.db"), id, cwd]), "seed");
  const claudeReal = realClaude(claude);
  if (claudeReal === null) {
    say("no real Claude Code binary found behind the claude on the path");
    return finish("CANNOT JUDGE");
  }
  symlinkSync(claudeReal, join(bin, "claude"));
  const env: Record<string, string> = {
    HOME: home,
    DEVD_HOME: dh,
    PATH: `${bin}:${nodeBinOf(claudeReal)}${process.execPath.replace(/\/[^/]*$/, "")}:/usr/bin:/bin`,
    MISE_YES: "1",
    MISE_TRUSTED_CONFIG_PATHS: home,
    TZ: "UTC",
    LANG: "C.UTF-8",
    USER: process.env.USER ?? "u",
    CLAUDE_CONFIG_DIR: claudeDir,
    DEVD_SESSION_PLATFORM: "darwin",
    DEVD_GROOM_PLATFORM: "darwin",
    DEVD_ALLOW_SOURCE_MIGRATION: "1",
  };
  // The pane is read while the resume waits: a session that ends at once leaves no pane after.
  const seen = join(root, "pane-seen.txt");
  const watcher = spawn(
    "sh",
    [
      "-c",
      `for i in $(seq 1 40); do tmux -L devd-${id} capture-pane -p -t devd-${id} > "$0.new" 2>/dev/null && [ -s "$0.new" ] && mv "$0.new" "$0"; sleep 0.2; done`,
      seen,
    ],
    { stdio: "ignore" },
  );
  const resumed = sh(join(bin, "devd"), ["resume", "em"], { cwd, env, seconds: 90 });
  watcher.kill();
  say(
    `devd resume em: exit ${resumed.status}: ${(resumed.stderr || resumed.stdout).slice(0, 200)}`,
  );
  const claudeVersion = sh(join(bin, "claude"), ["--version"], { env, seconds: 30 });
  say(`claude ${claudeVersion.stdout.trim()} (${claudeReal})`);
  if (resumed.status !== 0) {
    // What the session wrote before it ended says why it ended.
    const locks = join(dh, "locks");
    for (const f of readdirSync(locks).filter((n) => n.startsWith("log-"))) {
      say(`log ${f}: ${readFileSync(join(locks, f), "utf8").slice(-600)}`);
    }
    if (existsSync(seen))
      say(`last screen of the pane:\n${readFileSync(seen, "utf8").slice(0, 800)}`);
  }
  await sleep(10_000);
  const db = new Database(join(dh, "devd.db"), { readonly: true });
  const stored = db
    .query<{ conversation_id: string | null }, [string]>(
      "SELECT conversation_id FROM sessions WHERE session_id = ?",
    )
    .get(id)?.conversation_id;
  db.close();
  const procs = sh("ps", ["-eo", "args"])
    .stdout.split("\n")
    .filter((l) => /^(\S*\/)?claude /.test(l) && /--(session-id|resume) /.test(l));
  const running = procs.filter((l) => l.includes(`--session-id ${stored ?? "none"}`));
  const pane = spawnSync("tmux", ["-L", `devd-${id}`, "list-panes", "-a"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  // The screen of the pane says why a session stays up, when a phase does not go as expected.
  const screen = spawnSync("tmux", ["-L", `devd-${id}`, "capture-pane", "-p", "-t", `devd-${id}`], {
    encoding: "utf8",
    timeout: 15_000,
  });
  const shown = (screen.stdout ?? "").split("\n").filter((l) => l.trim() !== "");
  if (shown.length > 0) say(`pane screen (${tag}):\n${shown.slice(0, 8).join("\n")}`);
  return {
    code: resumed.status,
    stored: stored ?? "",
    id,
    running: running.length,
    any: procs.some((l) => l.includes(id)),
    pane: pane.status === 0,
  };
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

type Facts = Awaited<ReturnType<typeof phase>>;
function judgeHead(f: Facts): void {
  check(f.code === 0, `devd resume em exits 0 (${f.code})`);
  check(
    f.stored !== "" && f.stored !== f.id,
    `the session holds a new conversation id (${f.stored || "none"})`,
  );
  check(f.pane, "a tmux pane of the session exists");
  check(f.running > 0, `Claude Code runs with the new conversation id (${f.running} process)`);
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
    judgeHead(await phase("installed", Bun.which("devd") ?? "devd"));
    return finish(failures === 0 ? "PASS" : "FAIL");
  }
  const cli = build(join(out, "this-cli"), undefined);
  judgeHead(await phase("this", cli.devd));
  const added = must(
    sh(
      "git",
      ["log", "-S", "resumeRefusal(", "--format=%H", "--", "src/sessions/macos/runner.ts"],
      { cwd: here },
    ),
    "git log",
  )
    .split("\n")
    .at(-1);
  const base =
    flag("--base") ??
    (added ? must(sh("git", ["rev-parse", `${added}^`], { cwd: here }), "base") : "HEAD");
  say(`base commit ${base}`);
  const old = build(join(out, "base-cli"), base);
  const f = await phase("base", old.devd);
  check(f.code === 1, `base: devd resume em exits 1 (${f.code})`);
  check(f.running === 0 && !f.any, "base: no Claude Code process runs");
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
