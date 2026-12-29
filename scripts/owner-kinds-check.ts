// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads its own arguments.
// biome-ignore-all lint/plugin: a check script reads wall time and the tree itself.
/**
 * Real run: the example rules of scripts/owner-scan.rules.example stop one value of each of the
 * nine kinds of owner value. No model is called.
 *
 *   bun scripts/owner-kinds-check.ts --out <dir> [--base <rev>]
 *       Before the merge, on this checkout:
 *       1. a tracked file of a temp git repo holds the nine values, one per line; the scan with
 *          the example rules prints nine hits on lines 1 to 9 and exits 1;
 *       2. a clean file exits 0 with no output;
 *       3. the same nine values with the example rules of the base commit give six hits;
 *       4. test/unit/no-owner-literals.test.ts passes with OWNER_SCAN_RULES set to the example;
 *       5. `scripts/lint.sh` ends with `lint passed`;
 *       6. test/integration/scripts/budgets-4core.test.ts passes.
 *   bun scripts/owner-kinds-check.ts --installed --out <dir>
 *       After the deploy, from this checkout (the landed commit): prints the version of the
 *       installed `devd` and whether its release tag holds the landed commit. On a scratch
 *       checkout of that tag it repeats checks 1 and 2. It writes nothing to the store of HQ.
 *
 * Exit 0 and `RESULT: PASS`; exit 1 and `RESULT: FAIL` when a step is not true; exit 2 and
 * `RESULT: CANNOT JUDGE` when the installed version does not hold the landed commit. The report
 * is <dir>/report.txt.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const installed = process.argv.includes("--installed");
const outArg = arg("--out");
if (outArg === undefined)
  throw new Error(
    "usage: bun scripts/owner-kinds-check.ts [--installed] --out <dir> [--base <rev>]",
  );
const out = resolve(outArg);
const here = resolve(import.meta.dir, "..");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const lines: string[] = [];
const say = (l: string) => {
  lines.push(l);
  console.log(l);
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failed = false;
const check = (what: string, ok: boolean) => {
  say(`${ok ? "ok" : "FAIL"}: ${what}`);
  if (!ok) failed = true;
};
process.on("uncaughtException", (e) => {
  say(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
  finish("FAIL");
});

const DEADLINE = installed ? Date.now() + 240_000 : Number.POSITIVE_INFINITY;
const left = (cap: number) => Math.max(1000, Math.min(cap, DEADLINE - Date.now()));
const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: left(120_000),
    killSignal: "SIGKILL",
    maxBuffer: 1 << 28,
  });
const mustGit = (cwd: string, ...args: string[]) => {
  const r = git(cwd, ...args);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
let runs = 0;
/** Runs a child with its output in a file, so that no pipe holds the call open. */
const run = (cwd: string, cmd: string, args: string[], timeout: number, env = {}) => {
  const file = join(out, `run-${++runs}.txt`);
  const fd = openSync(file, "w");
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: ["ignore", fd, fd],
    timeout: left(timeout),
    killSignal: "SIGKILL",
    env: { ...process.env, ...env },
  });
  closeSync(fd);
  return { status: r.status, text: readFileSync(file, "utf8") };
};

/** One placeholder value of each kind, in the order of the report. */
const VALUES = [
  "example-handle",
  "someone@example.invalid",
  "example-name",
  "example-vm-7",
  "example-project-42",
  ["example-host", "tail1a2b", "ts", "net"].join("."),
  "EXTEAM-123",
  "example-svc-worker",
  "api.example-host.invalid",
];

const scratch = mkdtempSync(join(tmpdir(), "owner-kinds-"));
const repo = join(scratch, "repo");
mkdirSync(repo);
mustGit(repo, "init", "-q");
writeFileSync(join(repo, "nine.txt"), `${VALUES.join("\n")}\n`);
writeFileSync(join(repo, "clean.txt"), "nothing private here\n");
mustGit(repo, "add", ".");

/** Scans a file of the temp repo with the given script and rules. */
const scan = (script: string, rules: string, file: string) =>
  run(repo, "bash", [script, file], 60_000, { OWNER_SCAN_RULES: rules });
const hitLines = (text: string) => text.split("\n").filter((l) => l !== "");

/** Checks 1 and 2 with the scripts of a tree. */
const nineAndClean = (tree: string, label: string) => {
  const script = join(tree, "scripts/owner-scan.sh");
  const rules = join(tree, "scripts/owner-scan.rules.example");
  const nine = scan(script, rules, "nine.txt");
  const hits = hitLines(nine.text);
  say(`${label}: ${hits.length} hits on the nine values, exit ${nine.status}`);
  check(
    `${label}: the example rules print nine hits on lines 1 to 9 and exit 1`,
    nine.status === 1 &&
      hits.length === 9 &&
      hits.every((l, i) => l === `nine.txt:${i + 1}: ${VALUES[i]}`),
  );
  const clean = scan(script, rules, "clean.txt");
  check(`${label}: a clean file exits 0 with no output`, clean.status === 0 && clean.text === "");
};

if (installed) {
  const devd = Bun.which("devd");
  if (devd === null) {
    say("no installed devd on PATH");
    finish("CANNOT JUDGE");
  }
  git(here, "fetch", "--quiet", "--tags", "origin");
  const shown = run(here, devd ?? "devd", ["--version"], 60_000);
  const version = shown.status === 0 ? (shown.text.trim().split(/\s+/)[0] ?? "") : "";
  const commit = git(here, "rev-parse", "HEAD").stdout.trim();
  say(`installed version: ${version === "" ? "unknown" : version}`);
  say(`landed commit (head of this checkout): ${commit}`);
  const tag = `refs/tags/v${version}`;
  const tagged = version !== "" && git(here, "rev-parse", "--verify", "--quiet", `${tag}^{commit}`);
  const held =
    tagged !== false &&
    tagged.status === 0 &&
    git(here, "merge-base", "--is-ancestor", commit, tag).status === 0;
  say(`release tag v${version} holds it: ${held}`);
  if (!held) finish("CANNOT JUDGE");
  const dir = join(out, "at-tag");
  git(here, "worktree", "prune");
  mustGit(here, "worktree", "add", "--detach", dir, tag);
  nineAndClean(dir, `tag v${version}`);
  check("the run ended inside its deadline of 4 minutes", Date.now() < DEADLINE);
  finish(failed ? "FAIL" : "PASS");
}

const base = arg("--base") ?? mustGit(here, "merge-base", "HEAD", "origin/main");
say(`base commit ${base.slice(0, 12)}, head ${mustGit(here, "rev-parse", "HEAD").slice(0, 12)}`);
nineAndClean(here, "checkout");

// 3: the example rules of the base give six hits.
const baseRules = join(scratch, "base.rules");
writeFileSync(baseRules, `${git(here, "show", `${base}:scripts/owner-scan.rules.example`).stdout}`);
const old = scan(join(here, "scripts/owner-scan.sh"), baseRules, "nine.txt");
const oldHits = hitLines(old.text);
say(`base rules: ${oldHits.length} hits on the nine values, exit ${old.status}`);
check(
  "the example rules of the base commit give six hits",
  old.status === 1 && oldHits.length === 6,
);

// 4 to 6.
const literals = run(here, "bun", ["test", "test/unit/no-owner-literals.test.ts"], 300_000, {
  OWNER_SCAN_RULES: join(here, "scripts/owner-scan.rules.example"),
});
check("test/unit/no-owner-literals.test.ts passes with the example rules", literals.status === 0);
const lint = run(here, "bash", ["scripts/lint.sh"], 600_000);
check(
  "scripts/lint.sh ends with lint passed",
  lint.status === 0 && lint.text.trimEnd().split("\n").pop()?.includes("lint passed") === true,
);
const budgets = run(
  here,
  "bun",
  ["test", "test/integration/scripts/budgets-4core.test.ts"],
  300_000,
);
check("test/integration/scripts/budgets-4core.test.ts passes", budgets.status === 0);

rmSync(scratch, { recursive: true, force: true });
finish(failed ? "FAIL" : "PASS");
