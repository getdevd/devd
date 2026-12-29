// Real run: `devd verify` proves a fix with the repo's own test command.
//
// usage: bun scripts/fix-check-default-check.ts --out DIR [--installed] [--base REV]
//
// In a scratch devd home the script makes a Bun repo and sets it up with `devd repo add`. A branch
// of that repo fixes a function and adds a test file for it. Its check file names only the test file:
// no command. The first `devd verify` of that card must pass and report one test that fails on
// the base and passes on the change. The devd of the base commit (--base, default: the parent of
// the commit that added this script) must end with check-invalid.
//
// --installed: the installed `devd` only, no base run. It ends with RESULT: CANNOT JUDGE when
// the release of the installed `devd` does not hold the head commit of this checkout.
// No model call is made.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and devd itself.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error(
    "usage: bun scripts/fix-check-default-check.ts --out DIR [--installed] [--base REV]",
  );
  process.exit(2);
}
const outDir = resolve(out);
const installed = argv.includes("--installed");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(outDir, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};
/** The environment of a child: no session or tool variable of the caller reaches the scratch run. */
const cleanEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC|GIT_DIR$|GIT_WORK_TREE$)/.test(k),
    ),
  );
const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
) => {
  const r = spawnSync("timeout", ["-k", "10", String(o.seconds ?? 120), ...cmd], {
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

const CARD = "CHK-1";
const TEST_FILE = "test/multiply.test.ts";
const TEST_BODY = `import { expect, test } from "bun:test";
import { multiply } from "../src/multiply.ts";
test("multiplies two numbers", () => {
  expect(multiply(3, 4)).toBe(12);
});
`;

/** A folder with a `devd` that runs the CLI of the tree at `src`. */
function wrapper(dir: string, src: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh\nexec bun ${join(src, "src", "cli", "main.ts")} "$@"\n`,
    { mode: 0o755 },
  );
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

/** One phase: set up the repo with `repo add`, add the card branch, run the first `devd verify`. */
function phase(tag: string, bin: string, expectAccepted: boolean): void {
  const dir = join(outDir, tag);
  const home = join(dir, "home");
  const devdHome = join(home, ".devd");
  mkdirSync(devdHome, { recursive: true });
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  const env = {
    HOME: home,
    DEVD_HOME: devdHome,
    PATH: `${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
  };
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({
      name: "scratch",
      scripts: { lint: "true", test: "bun test" },
      dependencies: { dep: "file:./dep" },
    }),
  );
  // A local package, so `bun install` writes a lockfile with no network.
  mkdirSync(join(repo, "dep"), { recursive: true });
  writeFileSync(
    join(repo, "dep", "package.json"),
    JSON.stringify({ name: "dep", version: "1.0.0" }),
  );
  writeFileSync(join(repo, "src", "keep.ts"), "export const keep = 1;\n");
  // The command exists on the base but is wrong, so the new test fails there by assertion.
  writeFileSync(
    join(repo, "src", "multiply.ts"),
    "export const multiply = (a: number, b: number) => a + b;\n",
  );
  writeFileSync(
    join(repo, "test", "keep.test.ts"),
    `import { expect, test } from "bun:test";\nimport { keep } from "../src/keep.ts";\ntest("keeps", () => expect(keep).toBe(1));\n`,
  );
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n.devd/\n");
  git(repo, "init", "-q", "-b", "main");
  const installRun = sh(["bun", "install"], { cwd: repo, env });
  if (installRun.code !== 0) say(`bun install exit ${installRun.code}: ${installRun.err}`);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const add = sh(
    [
      "devd",
      "repo",
      "add",
      repo,
      "--project",
      "PROOF",
      "--default-branch",
      "main",
      "--policy",
      "library",
    ],
    { env, seconds: 200 },
  );
  say(`--- phase ${tag}: devd repo add exit ${add.code}`);
  for (const line of `${add.out}\n${add.err}`.split("\n").filter(Boolean).slice(-6))
    say(`  ${line.slice(0, 200)}`);
  const wt = join(repo, ".devd", "worktrees", "card");
  git(repo, "worktree", "add", "-q", "-b", "card", wt);
  writeFileSync(
    join(wt, "src", "multiply.ts"),
    "export const multiply = (a: number, b: number) => a * b;\n",
  );
  writeFileSync(join(wt, TEST_FILE), TEST_BODY);
  git(wt, "add", "src", "test");
  git(wt, "commit", "-q", "-m", "Fix multiply and test it");
  mkdirSync(join(wt, ".devd"), { recursive: true });
  writeFileSync(
    join(wt, ".devd", "check.json"),
    JSON.stringify({ targeted_tests: [TEST_FILE], fix_check: { test_files: [TEST_FILE] } }),
  );
  const r = sh(["devd", "verify", "--card", CARD, "--check", ".devd/check.json"], {
    cwd: wt,
    env,
    seconds: 200,
  });
  say(`devd verify exit ${r.code}`);
  const text = `${r.out}\n${r.err}`;
  for (const line of text.split("\n").filter(Boolean).slice(-12)) say(`  ${line.slice(0, 200)}`);
  if (expectAccepted) {
    check(r.code === 0, "the first devd verify passes");
    check(
      /1 test\(s\) fail on base/.test(text),
      "verify reports one test that fails on the base and passes on the change",
    );
  } else {
    check(r.code !== 0, "the first devd verify of the base commit does not pass");
    check(text.includes("check-invalid"), "the base commit ends with check-invalid");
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
  say("the release of the installed devd holds the head commit");
  phase("installed", "", true);
} else {
  phase("this", wrapper(join(outDir, "this-cli"), here), true);
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/fix-check-default-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  say(`base commit: ${base}`);
  const baseSrc = join(outDir, "base-cli", "base-src");
  mkdirSync(join(outDir, "base-cli"), { recursive: true });
  git(here, "worktree", "add", "--detach", baseSrc, base);
  symlinkSync(join(here, "node_modules"), join(baseSrc, "node_modules"));
  try {
    phase("base", wrapper(join(outDir, "base-cli"), baseSrc), false);
  } finally {
    git(here, "worktree", "remove", "--force", baseSrc);
  }
}
finish(failures === 0 ? "PASS" : "FAIL");
