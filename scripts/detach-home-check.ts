// Real run of a detached devd call: it finishes its work in the DEVD_HOME of its caller.
//
// usage: bun scripts/detach-home-check.ts --out DIR [--installed] [--base REV]
//
// The script makes a scratch HOME and a separate scratch DEVD_HOME outside it, and a git
// repository with one need whose recipe writes a file. It runs `devd needs install`, which starts
// a detached `devd needs exec`, then `devd needs wait`. The store in the scratch DEVD_HOME must
// hold the need as ready, the file must exist, and the scratch HOME must hold no devd store. The
// same steps with the devd of the base commit (--base, default: the parent of the commit that
// added this script) must not make the need ready, because that detached call opens the default
// folder.
//
// --installed: the same steps with the installed `devd` only, no base run.
//
// It reads and writes only its scratch folders and never opens the real devd home. No model call
// is made. The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and devd itself.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { systemClock } from "../src/core/clock.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error("usage: bun scripts/detach-home-check.ts --out DIR [--installed] [--base REV]");
  process.exit(2);
}
const installed = argv.includes("--installed");
const outDir = resolve(out);
mkdirSync(outDir, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const finish = (): never => {
  const pass = failures.length === 0;
  say(`RESULT: ${pass ? "PASS" : "FAIL"}`);
  writeFileSync(join(outDir, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(pass ? 0 : 1);
};
/** The caller's session and tool variables never reach the scratch run. */
const cleanEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC|GIT_DIR$|GIT_WORK_TREE$)/.test(k),
    ),
  );
const DEADLINE = systemClock.now() + 280_000;
const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
) => {
  const left = Math.floor((DEADLINE - systemClock.now()) / 1000) - 10;
  if (left < 1) {
    say("the run passed its deadline of 5 minutes");
    failures.push("deadline");
    finish();
  }
  const r = spawnSync("timeout", ["-k", "5", String(Math.min(o.seconds ?? 60, left)), ...cmd], {
    cwd: o.cwd ?? here,
    env: { ...cleanEnv(), ...o.env },
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const git = (cwd: string, ...args: string[]): string => {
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

/** A folder with a `devd` executable that scripts/build-binary.sh compiled from the tree at `src`. */
function build(dir: string, src: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const r = sh(["bash", join(src, "scripts", "build-binary.sh"), join(bin, "devd")], {
    cwd: src,
    seconds: 150,
  });
  say(`build of ${src}: exit ${r.code}`);
  if (r.code !== 0) {
    say((r.err || r.out).slice(-300));
    failures.push("the build failed");
    finish();
  }
  return bin;
}

const NEED = "marker";

/** One phase: install a need through a detached call and read the scratch folders. */
function phase(tag: string, bin: string, expectReady: boolean): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  const home = join(dir, "home");
  const devdHome = join(dir, "devd-home");
  const repo = join(dir, "repo");
  const file = join(dir, "recipe-wrote-this");
  for (const d of [home, devdHome, repo]) mkdirSync(d, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README"), "x\n");
  git(repo, "add", "README");
  git(repo, "commit", "-q", "-m", "base");
  say(`--- phase ${tag}: HOME ${home}, DEVD_HOME ${devdHome}`);
  const env = {
    HOME: home,
    DEVD_HOME: devdHome,
    PATH: `${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
  };
  const run = (args: string[], seconds = 60) => {
    const r = sh(["devd", ...args], { cwd: repo, env, seconds });
    say(`devd ${args.slice(0, 2).join(" ")} exit ${r.code}: ${(r.out || r.err).slice(0, 200)}`);
    return r;
  };
  const added = run([
    "needs",
    "add",
    NEED,
    "--level",
    "repo",
    "--repo",
    "scratch",
    "--install",
    `touch ${file}`,
    "--check",
    `test -f ${file}`,
  ]);
  check(added.code === 0, "the need is stored in the scratch DEVD_HOME");
  const started = run(["needs", "install", NEED, "--repo", "scratch"]);
  check(started.code === 0, "needs install started the detached call");
  const waited = run(["needs", "wait", NEED, "--repo", "scratch"], expectReady ? 120 : 40);
  const listed = run(["needs", "list", "--repo", "scratch"]);
  const ready = waited.code === 0 && /\bready\b/.test(listed.out);
  const wrote = existsSync(file);
  say(`need ready: ${ready}; recipe file exists: ${wrote}`);
  const stray = existsSync(join(home, ".devd")) ? readdirSync(join(home, ".devd")) : [];
  say(`scratch HOME .devd entries: ${stray.join(", ") || "(none)"}`);
  if (expectReady) {
    check(ready, "the store in the scratch DEVD_HOME holds the need as ready");
    check(wrote, "the file of the recipe exists");
    check(
      !stray.some((n) => /store|\.db|\.sqlite/.test(n)),
      "the scratch HOME has no .devd folder with a store",
    );
  } else {
    check(!ready, "the base build does not make the need ready");
  }
}

if (installed) {
  phase("installed", "", true);
} else {
  phase("this", build(join(outDir, "this-cli"), here), true);
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/detach-home-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  say(`base commit: ${base}`);
  const baseSrc = join(outDir, "base-cli", "base-src");
  rmSync(join(outDir, "base-cli"), { recursive: true, force: true });
  mkdirSync(join(outDir, "base-cli"), { recursive: true });
  git(here, "worktree", "add", "--detach", baseSrc, base);
  symlinkSync(join(here, "node_modules"), join(baseSrc, "node_modules"));
  try {
    phase("base", build(join(outDir, "base-cli"), baseSrc), false);
  } finally {
    git(here, "worktree", "remove", "--force", baseSrc);
  }
}
finish();
