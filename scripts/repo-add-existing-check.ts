// Real run: `devd repo add` finishes a repository that already holds its devd config.
//
// usage: bun scripts/repo-add-existing-check.ts --out DIR [--installed]
//
// In a scratch home, with a real git repository that holds a config with shell commands for the
// gate and no package.json, it runs the real `devd repo add <repo> --project PROOF` and checks:
// exit 0, the global config holds the project and tick.auto_spawn true, and git shows no change.
// Default: the CLI built from this checkout, then the same call with the CLI built from the
// parent of the commit that added this script: it must exit non-zero and add no project.
// --installed: the installed `devd` only, with the head steps. It ends with RESULT: CANNOT JUDGE
// when the installed release does not hold the head commit of this checkout.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const outArg = argv.indexOf("--out") < 0 ? undefined : argv[argv.indexOf("--out") + 1];
if (outArg === undefined) {
  console.error("usage: bun scripts/repo-add-existing-check.ts --out DIR [--installed]");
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
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};
function finish(result: "PASS" | "FAIL" | "CANNOT JUDGE"): never {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
}

const run = (cmd: string[], cwd: string, env?: Record<string, string>) => {
  const r = spawnSync("timeout", ["-k", "5", "240", ...cmd], {
    cwd,
    env: env ?? process.env,
    encoding: "utf8",
  });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};
const git = (cwd: string, ...a: string[]) => run(["git", ...a], cwd);

/** One scratch repo: a git repo with a committed config, shell gate commands, no package.json. */
function makeRepo(name: string): string {
  const repo = join(out, name, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    `${JSON.stringify(
      {
        lint: ["sh", "-c", "true"],
        test: ["sh", "-c", "mkdir -p .devd && echo '<testsuites/>' > .devd/test-report.json"],
        test_report: ".devd/test-report.json",
        default_branch: "main",
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(repo, "README.md"), "proof\n");
  writeFileSync(join(repo, ".gitignore"), ".devd/test-report.json\n");
  const id = ["-c", "user.name=proof", "-c", "user.email=proof@example.invalid"];
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-f", ".");
  git(repo, ...id, "commit", "-q", "-m", "proof repo");
  return repo;
}

const Global = z.object({
  projects: z.record(z.string(), z.unknown()).optional(),
  tick: z.object({ auto_spawn: z.unknown().optional() }).optional(),
});

/** Runs `repo add` with `bin` in a fresh scratch home and returns what it left behind. */
function attempt(name: string, bin: string) {
  const repo = makeRepo(name);
  const devdHome = join(out, name, "devd");
  const home = join(out, name, "home");
  mkdirSync(devdHome, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    DEVD_HOME: devdHome,
  };
  const r = run([bin, "repo", "add", repo, "--project", "PROOF"], repo, env);
  say(`--- ${name}: devd repo add exit ${r.code}\n${r.out}`);
  const file = join(devdHome, "config.json");
  const g = existsSync(file) ? Global.parse(JSON.parse(readFileSync(file, "utf8"))) : {};
  return {
    code: r.code,
    project: g.projects !== undefined && Object.hasOwn(g.projects, "PROOF"),
    spawn: g.tick?.auto_spawn,
    changed: git(repo, "status", "--porcelain", "--untracked-files=no").out,
  };
}

function build(dir: string, bin: string): boolean {
  const r = run(["bash", join(dir, "scripts", "build-binary.sh"), bin], dir);
  if (r.code !== 0) say(`cannot build the CLI in ${dir}: ${r.out.slice(0, 300)}`);
  return r.code === 0;
}

function installedHeld(): boolean {
  const shown = run(["devd", "--version"], here);
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = git(here, "rev-parse", "HEAD").out;
  say(`installed devd: ${version === "" ? "unknown" : version}; checkout commit: ${commit}`);
  if (version === "") return false;
  return git(here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`).code === 0;
}

function headSteps(bin: string): void {
  const h = attempt("head", bin);
  check(h.code === 0, "repo add with the config as it is exits 0");
  check(h.project, "the global config holds the project");
  check(h.spawn === true, "tick.auto_spawn is true");
  check(h.changed === "", "git shows no changed tracked file in the repository");
}

if (installed) {
  if (!installedHeld()) finish("CANNOT JUDGE");
  headSteps("devd");
  finish(failures === 0 ? "PASS" : "FAIL");
}

const bin = join(out, "bin", "devd");
mkdirSync(join(out, "bin"), { recursive: true });
if (!build(here, bin)) finish("FAIL");
headSteps(bin);

const added = git(
  here,
  "log",
  "--diff-filter=A",
  "--format=%H",
  "--",
  "scripts/repo-add-existing-check.ts",
);
const first =
  added.out
    .split("\n")
    .filter((l) => l !== "")
    .pop() ?? "";
const base = first === "" ? "HEAD" : `${first}^`;
const baseDir = join(out, "base-tree");
say(`base commit: ${git(here, "rev-parse", base).out}`);
const wt = git(here, "worktree", "add", "--detach", baseDir, base);
if (wt.code !== 0) {
  say(`cannot check out the base: ${wt.out}`);
  finish("FAIL");
}
try {
  symlinkSync(join(here, "node_modules"), join(baseDir, "node_modules"));
  const baseBin = join(out, "bin", "devd-base");
  if (!build(baseDir, baseBin)) finish("FAIL");
  const b = attempt("base", baseBin);
  check(b.code !== 0, "the base commit exits non-zero on the same call");
  check(!b.project, "the base commit adds no project");
} finally {
  git(here, "worktree", "remove", "--force", baseDir);
}
finish(failures === 0 ? "PASS" : "FAIL");
