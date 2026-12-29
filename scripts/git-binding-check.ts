// Real run of the fix check of a Mac Engineer: the new test file reaches the base checkout.
//
// usage: bun scripts/git-binding-check.ts --out DIR [--installed] [--base REV]
//
// In a scratch devd home the script makes a git repository and a worktree with one commit that
// fixes a function and adds a new test file, and a check file that declares the test file. It
// runs `devd verify` in the worktree with GIT_DIR and GIT_WORK_TREE set to the git folder and the
// root of the worktree, as `devd relay` sets them. The fix check command records the checkout it
// runs in and whether the new test file there holds the contents of the commit. Verify must
// accept the check. The same steps with the devd of the base commit (--base, default: the parent
// of the commit that added this script) must refuse it: the file is absent in the base checkout.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It reads and writes only its scratch folder. No model call is made.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and devd itself.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  console.error("usage: bun scripts/git-binding-check.ts --out DIR [--installed] [--base REV]");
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
    Object.entries(process.env).filter(
      ([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC|GIT_DIR$|GIT_WORK_TREE$)/.test(k),
    ),
  );
/** One deadline for the whole run: 4 minutes 40 s, so the report is written inside 5 minutes. */
const DEADLINE = systemClock.now() + 280_000;
const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
) => {
  const left = Math.floor((DEADLINE - systemClock.now()) / 1000) - 10;
  if (left < 1) {
    say("the run passed its deadline of 5 minutes");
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

const TEST_FILE = "test/new.test.ts";
const TEST_BODY = `import { expect, test } from "bun:test";
import { add } from "../src/add.ts";
test("adds two numbers", () => {
  expect(add(1, 2)).toBe(3);
});
`;
const CARD = "CHK-1";

/** The fix check: it records its checkout and compares the new test file with the commit's copy. */
const RECORD = [
  'side=$(basename "$PWD")',
  'echo "$PWD" >> "$CHK_EVID/paths"',
  'if [ ! -e test/new.test.ts ]; then echo "$PWD absent" >> "$CHK_EVID/content"; elif cmp -s "$CHK_EVID/expected.ts" test/new.test.ts; then echo "$PWD same" >> "$CHK_EVID/content"; else echo "$PWD different" >> "$CHK_EVID/content"; fi',
  "bun test --reporter=junit --reporter-outfile=.devd/junit.xml test/new.test.ts",
  "code=$?",
  'cp .devd/junit.xml "$CHK_EVID/junit-$side.xml" 2>/dev/null',
  "exit $code",
].join("\n");

/** The scratch repository: a base commit with a broken function, and a worktree with the fix. */
function seedRepo(root: string): string {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "src", "add.ts"),
    "export const add = (a: number, b: number) => a - b;\n",
  );
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: ".devd/junit.xml",
      verify: { targeted_cmd: "bun test {files}", test_globs: ["test/**/*.test.ts"] },
    }),
  );
  git(repo, "add", "src");
  git(repo, "commit", "-q", "-m", "base");
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "exclude"), ".devd/\n");
  const wt = join(repo, ".devd", "worktrees", "card");
  git(repo, "worktree", "add", "-q", "-b", "card", wt);
  writeFileSync(join(wt, "src", "add.ts"), "export const add = (a: number, b: number) => a + b;\n");
  mkdirSync(join(wt, "test"), { recursive: true });
  writeFileSync(join(wt, TEST_FILE), TEST_BODY);
  git(wt, "add", "src", "test");
  git(wt, "commit", "-q", "-m", "Fix add and test it");
  mkdirSync(join(wt, ".devd"), { recursive: true });
  writeFileSync(
    join(wt, ".devd", "check.json"),
    JSON.stringify({
      targeted_tests: [TEST_FILE],
      fix_check: { command: ["bash", "-c", RECORD], test_files: [TEST_FILE] },
    }),
  );
  return wt;
}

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

const readIf = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
const linesOf = (path: string): string[] =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];

/** One phase: `devd verify` in the worktree with the two relay variables set. */
function phase(tag: string, bin: string, expectAccepted: boolean): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  const evid = join(dir, "evidence");
  mkdirSync(evid, { recursive: true });
  writeFileSync(join(evid, "expected.ts"), TEST_BODY);
  const wt = seedRepo(join(dir, "scratch"));
  const home = join(dir, "home", ".devd");
  mkdirSync(home, { recursive: true });
  const gitDir = git(wt, "rev-parse", "--absolute-git-dir");
  say(`--- phase ${tag}: worktree ${wt}`);
  say(`GIT_DIR=${gitDir} GIT_WORK_TREE=${wt}`);
  const r = sh(["devd", "verify", "--card", CARD, "--check", ".devd/check.json"], {
    cwd: wt,
    seconds: 150,
    env: {
      DEVD_HOME: home,
      HOME: join(dir, "home"),
      PATH: `${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
      CHK_EVID: evid,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: wt,
    },
  });
  say(`devd verify exit ${r.code}`);
  for (const line of `${r.out}\n${r.err}`.split("\n").filter(Boolean).slice(-8))
    say(`  ${line.slice(0, 200)}`);
  const content = linesOf(join(evid, "content"));
  const baseLine = content.find((l) => !l.startsWith(`${wt} `));
  say(`fix check checkouts: ${linesOf(join(evid, "paths")).join(", ") || "(none)"}`);
  say(`new test file in them: ${content.join("; ") || "(none)"}`);
  check(baseLine !== undefined, "the fix check ran in a base checkout apart from the worktree");
  const baseXml = readIf(join(evid, "junit-checkout.xml"));
  const headXml = readIf(join(evid, "junit-card.xml"));
  const baseFailed = /<failure/.test(baseXml);
  const headPassed = /<testcase/.test(headXml) && !/<(failure|error)/.test(headXml);
  say(
    `base test result: ${baseXml === "" ? "(none)" : baseFailed ? "failed by assertion" : "no assertion failure"}`,
  );
  say(`head test result: ${headXml === "" ? "(none)" : headPassed ? "passed" : "not passed"}`);
  if (expectAccepted) {
    check(r.code === 0, "verify accepted the fix check");
    check(
      baseLine?.endsWith(" same") === true,
      "the base checkout holds the new test file with the contents of the commit",
    );
    check(baseFailed && !/<error/.test(baseXml), "the new test fails by assertion on the base");
    check(headPassed, "the new test passes on the head");
  } else {
    check(r.code !== 0, "verify refused the fix check");
    check(baseLine?.endsWith(" absent") === true, "the base checkout lacks the new test file");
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
  phase("installed", "", true);
} else {
  phase("this", wrapper(join(outDir, "this-cli"), here), true);
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/git-binding-check.ts",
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
    phase("base", wrapper(join(outDir, "base-cli"), baseSrc), false);
  } finally {
    git(here, "worktree", "remove", "--force", baseSrc);
  }
}
finish(failures.length === 0 ? "PASS" : "FAIL");
