// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads its own arguments.
// biome-ignore-all lint/plugin: a check script reads wall time and the tree itself.
/**
 * Real run: the public tree holds only the scripts and docs on the keep lists. No model is called.
 *
 *   bun scripts/public-tree-check.ts --out <dir> [--base <rev>]
 *       Before the merge, on this checkout:
 *       1. the tracked files of scripts/ and docs/ are all on the keep lists;
 *       2. the same check on the base commit (default: the merge base with origin/main) finds
 *          files outside them;
 *       3. each test that the change deletes or edits is classified by what it verifies: a removed
 *          file itself, product behaviour that uses a removed file as a helper, or a mention.
 *          A deleted test must verify a removed file; a kept test must not use one;
 *       4. the backup-under-writes test keeps every assertion;
 *       5. `scripts/build-binary.sh` builds a binary that reports the version of package.json;
 *       6. `scripts/lint.sh` ends with `lint passed`, each check at PASS;
 *       7. `scripts/test-run.sh --all` exits 0.
 *   bun scripts/public-tree-check.ts --installed --out <dir>
 *       After the deploy, from this checkout (the landed commit): prints the version of the
 *       installed `devd` and whether its release tag holds the landed commit. On a scratch checkout
 *       of that tag, the tracked files of scripts/ and docs/ are all on the keep lists and the
 *       binary builds. It runs no lint and no test, writes nothing to the store and calls no model.
 *
 * Exit 0 and `RESULT: PASS`; exit 1 and `RESULT: FAIL` when a step is not true; exit 2 and
 * `RESULT: CANNOT JUDGE` when the installed version does not hold the landed commit (with
 * `--installed`). The report is <dir>/report.txt.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { assertionsAbout } from "../test/helpers/assertion-subject.ts";
import { KEEP_DOCS, KEEP_SCRIPTS, outsideLists } from "../test/helpers/public-tree.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const installed = process.argv.includes("--installed");
const outArg = arg("--out");
if (outArg === undefined)
  throw new Error(
    "usage: bun scripts/public-tree-check.ts [--installed] --out <dir> [--base <rev>]",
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

/** The installed run ends in under 5 minutes: each child gets only the time that is left. */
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
const lined = (text: string) => text.split("\n").filter((l) => l !== "");
/** The tracked files of scripts/ and docs/ at a revision, or in the index when `rev` is absent. */
const tracked = (cwd: string, rev?: string) =>
  lined(
    rev === undefined
      ? mustGit(cwd, "ls-files", "scripts", "docs")
      : mustGit(cwd, "ls-tree", "-r", "--name-only", rev, "scripts", "docs"),
  );
let runs = 0;
/**
 * Runs a child in its own process group with its output in a file, so that no pipe holds the
 * call open. On the deadline the child dies, and then the whole group is killed.
 */
const run = (cwd: string, cmd: string, args: string[], timeout: number, env = {}) => {
  const file = join(out, `run-${++runs}.txt`);
  const fd = openSync(file, "w");
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: ["ignore", fd, fd],
    detached: true,
    timeout: left(timeout),
    killSignal: "SIGKILL",
    env: { ...process.env, ...env },
  });
  closeSync(fd);
  if (r.pid !== undefined && r.pid > 0) {
    try {
      process.kill(-r.pid, "SIGKILL");
    } catch {
      // The group is gone already: nothing is left to end.
    }
  }
  return { status: r.status, text: readFileSync(file, "utf8") };
};
/** Builds the binary of a checkout; says whether it reports the version of that checkout. */
const buildAndVersion = (cwd: string, label: string) => {
  const bin = join(out, `devd-${label}`);
  const built = run(cwd, "bash", ["scripts/build-binary.sh", bin], 300_000);
  check(`${label}: scripts/build-binary.sh exits 0`, built.status === 0);
  const wanted = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).version;
  const shown = run(cwd, bin, ["--version"], 60_000);
  say(`${label}: binary prints ${shown.text.trim().split("\n")[0]}`);
  check(
    `${label}: the binary reports the version of package.json (${wanted})`,
    shown.status === 0 && shown.text.trim().split(/\s+/)[0] === wanted,
  );
};
/** A detached checkout of a commit, with the dependencies of this tree. */
const checkout = (name: string, rev: string) => {
  const dir = join(out, name);
  git(here, "worktree", "prune");
  mustGit(here, "worktree", "add", "--detach", dir, rev);
  symlinkSync(join(here, "node_modules"), join(dir, "node_modules"));
  return dir;
};

if (installed) {
  // This checkout is the landed commit.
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
  const scratch = checkout("at-tag", tag);
  const files = tracked(scratch);
  const outside = outsideLists(files);
  say(`tag v${version}: ${files.length} tracked files under scripts/ and docs/`);
  for (const f of outside) say(`  outside the keep lists: ${f}`);
  check(
    "on the tag, every tracked file of scripts/ and docs/ is on a keep list",
    outside.length === 0,
  );
  buildAndVersion(scratch, "tag");
  check("the run ended inside its deadline of 4 minutes", Date.now() < DEADLINE);
  finish(failed ? "FAIL" : "PASS");
}

// A real run on this checkout, before the merge.
const base = arg("--base") ?? mustGit(here, "merge-base", "HEAD", "origin/main");
say(`base commit ${base.slice(0, 12)}, head ${mustGit(here, "rev-parse", "HEAD").slice(0, 12)}`);

// 1 and 2: the keep lists on the checkout and on the base.
const now = tracked(here);
const nowOutside = outsideLists(now);
say(`checkout: ${now.length} tracked files under scripts/ and docs/`);
for (const f of nowOutside) say(`  outside the keep lists: ${f}`);
check("the tracked files of scripts/ and docs/ are all on the keep lists", nowOutside.length === 0);
const before = tracked(here, base);
const removed = outsideLists(before);
say(
  `base: ${before.length} tracked files under scripts/ and docs/, ${removed.length} outside the lists`,
);
check("the same check on the base commit finds files outside the lists", removed.length > 0);

// 3: each affected test, by what its assertions verify.
const isTest = (f: string) => /^test\/.*(\.test\.ts|\.sh)$/.test(f);
const show = (rev: string, f: string) => git(here, "show", `${rev}:${f}`).stdout;
const removedSet = new Set(removed);
const removedBase = new Set(
  removed.map((f) => basename(f)).filter((n) => n.includes(".") && n.length >= 8),
);
const names = (text: string, loose = false) => {
  const hits = new Set<string>();
  for (const f of removedSet) if (text.includes(f)) hits.add(f);
  if (loose) for (const n of removedBase) if (text.includes(n)) hits.add(n);
  return hits;
};
/** How a test line names a file: a run, an import or a read is a use; a comment is a mention. */
const USE =
  /\b(import|from|require|readFileSync|existsSync|spawn|exec\w*|bash|bun|join|resolve|Bun\.file|source)\b/;
const usesIn = (text: string, hits: Set<string>, any = false) =>
  text.split("\n").some((l) => {
    const t = l.trim();
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return false;
    return [...hits].some((h) => l.includes(h)) && (any || USE.test(l));
  });
/** The text of a test and of the helpers it imports, one level deep. */
const withHelpers = (rev: string, f: string) => {
  const text = show(rev, f);
  const extra = [...text.matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/g)].map((m) => {
    const p = join(dirname(f), m[1] ?? "");
    return show(rev, p.replace(/^\.\//, ""));
  });
  return [text, ...extra].join("\n");
};
const diff = lined(
  mustGit(here, "diff", "--name-status", "--no-renames", base, "HEAD", "--", "test"),
);
/**
 * A deleted test whose assertions are not all on a value that comes from a removed file, or that
 * runs a kept script, is named here with the reason found when it was read, and with the test that
 * covers the product side where one exists. A covering test must exist in the checkout.
 */
const cleanup = {
  why: "it verifies the removed check-cleanup-hq.sh; disk-cleanup.sh is only the fixture that check runs",
  coveredBy: "test/integration/scripts/disk-cleanup.test.ts",
};
const viaCopy = {
  why: "the other assertions check a copy, a line or a count of what the removed script printed, called or wrote, or the fixture it ran on; none checks product code",
};
const setupOnly = {
  why: "its other assertion is the exit code of a setup command that builds the fixture; every other assertion is on the removed check",
};
const exportCheck = {
  why: "it verifies the removed export-clean.sh by the git repository that script writes; the assertions read that repository",
};
const policyFixture = {
  why: "it verifies the removed observation-policy module; the other assertions read the fixture objects that it passes to the module",
};
const ALLOW_DELETED: Record<string, { why: string; coveredBy?: string }> = {
  "review-tools-cost.test.ts": {
    why: "its other assertion checks the fixture records that it feeds to the removed cost report",
  },
  "check-deploy-ancestry-hq.test.ts": setupOnly,
  "check-own-share-reserve-hq.test.ts": setupOnly,
  "check-own-steps-first-hq.test.ts": setupOnly,
  "export-clean.test.ts": exportCheck,
  "observation-policy.test.ts": policyFixture,
  "tracker-roundtrip-real.test.ts": {
    why: "it runs against the owner's tracker",
  },
  "check-sweep-clear-flake-junit.test.ts": viaCopy,
  "clone-gate-direct-call.test.ts": viaCopy,
  "clone-gate-env-hq-form.test.ts": viaCopy,
  "clone-gate-env-hq-role.test.ts": viaCopy,
  "clone-gate-env-hq-spec.test.ts": viaCopy,
  "clone-gate-pick-empty-paths.test.ts": viaCopy,
  "clone-gate-run-mode.test.ts": viaCopy,
  "cost-report.test.ts": viaCopy,
  "deadline-diagnose.test.ts": viaCopy,
  "drill.test.ts": viaCopy,
  "hq-copy-no-source-store.test.ts": viaCopy,
  "installed-holds.test.ts": viaCopy,
  "level-resume-proof.test.ts": viaCopy,
  "live-proof-writers.test.ts": viaCopy,
  "mou-1936-redaction.test.ts": viaCopy,
  "outside-session-routing-evidence.test.ts": viaCopy,
  "prepare-refused-diagnose.test.ts": viaCopy,
  "review-synth.test.ts": viaCopy,
  "roadmap-skill-live.test.ts": viaCopy,
  "start-order-body-read-only.test.ts": viaCopy,
  "start-order-hq-setup-failure.test.ts": viaCopy,
  "start-order-rank-proof.test.ts": viaCopy,
  "stranded-acceptance.test.ts": viaCopy,
  "targets-24h-newer-schema.test.ts": viaCopy,
  "targets-24h.test.ts": viaCopy,
  "tester-phase-live-config.test.ts": viaCopy,
  "tester-phase-live-fixture.test.ts": viaCopy,
  "tester-phase-live-session-wait.test.ts": viaCopy,
  "tester-phase-live-verify.test.ts": viaCopy,
  "tester-phase-live.test.ts": viaCopy,
  "worker-resume-login-real-run.test.ts": viaCopy,
  "check-cleanup-closing-unknown.test.ts": cleanup,
  "check-cleanup-git-link-gone.test.ts": cleanup,
  "check-cleanup-hq.test.ts": cleanup,
  "check-cleanup-lookups.test.ts": cleanup,
  "check-cleanup-starts-run.test.ts": cleanup,
  "check-cleanup-three-targets.test.ts": cleanup,
};
const ALLOW_FEWER_CASES: Record<string, string> = {
  "cleaned-docs-parse.test.ts": "its checks of removed docs left",
  "contribution-policy.test.ts": "its checks of the removed policy script left",
};
const cases = (t: string) => (t.match(/^\s*(?:test|it)(?:\.each\([^)]*\))?\(/gm) ?? []).length;
const expects = (t: string) => (t.match(/\bexpect\(/g) ?? []).length;
const counts = { "removed file": 0, "product helper": 0, mention: 0 };
for (const row of diff) {
  const [status, file = ""] = row.split("\t");
  if (!isTest(file) || status === "A") continue;
  const old = withHelpers(base, file);
  const hits = names(old);
  if (status === "D") {
    const loose = names(old, true);
    if (!file.endsWith(".test.ts") && !file.endsWith(".sh")) continue;
    const allowed = ALLOW_DELETED[basename(file)];
    // A test that runs a kept script, reads a kept doc or imports product code of its own
    // verifies product behaviour: it stays, unless a reason and a covering test are named.
    const product = [...KEEP_SCRIPTS, ...KEEP_DOCS, "scripts/e2e/"].filter((k) =>
      usesIn(old, new Set([k])),
    );
    // A shell test has no expect() call: its commands run the removed script, or the test names none.
    const seen = !file.endsWith(".ts")
      ? { about: 1, other: [] as string[] }
      : assertionsAbout(
          show(base, file),
          (t) => names(t, true).size > 0,
          (spec) => {
            const target = join(dirname(file), spec);
            return [target, `${target}.ts`, join(target, "index.ts")]
              .map((p) => git(here, "show", `${base}:${p}`))
              .find((r) => r.status === 0)?.stdout;
          },
        );
    const subject = loose.size > 0 && usesIn(old, loose, true);
    if (subject && product.length === 0 && seen.other.length === 0 && seen.about > 0) {
      counts["removed file"]++;
      say(`deleted, every assertion is on a removed file (${seen.about} assertions): ${file}`);
    } else if (allowed !== undefined) {
      const covered = allowed.coveredBy === undefined || existsSync(join(here, allowed.coveredBy));
      check(
        `deleted, allowed: ${allowed.why}${allowed.coveredBy === undefined ? "" : `; covered by ${allowed.coveredBy}`}: ${file}`,
        covered,
      );
      if (loose.size > 0) counts["removed file"]++;
    } else {
      check(
        `deleted test verifies only removed files (it uses ${product.join(", ") || "no kept file"}; ${seen.other.length} assertions are on something else: ${seen.other.slice(0, 3).join(", ")}): ${file}`,
        false,
      );
    }
    continue;
  }
  const now = readFileSync(join(here, file), "utf8");
  const still = names(now);
  const stillUsed = still.size > 0 && usesIn(now, still);
  const used = hits.size > 0 && usesIn(old, hits);
  const oldText = show(base, file);
  const fewer = cases(now) < cases(oldText) || expects(now) < expects(oldText);
  const kind = used ? "product helper" : "mention";
  counts[kind]++;
  say(
    `kept, ${kind}: ${file} (cases ${cases(oldText)}->${cases(now)}, expects ${expects(oldText)}->${expects(now)})`,
  );
  check(`kept test names no removed file in a run, an import or a read: ${file}`, !stillUsed);
  const why = ALLOW_FEWER_CASES[basename(file)];
  if (fewer && why !== undefined) say(`  fewer cases or assertions, allowed (${why})`);
  else check(`kept test keeps its cases and assertions: ${file}`, !fewer);
}
say(`classified: ${JSON.stringify(counts)}`);

// 4: the backup-under-writes test keeps every assertion.
const BACKUP = "test/integration/core/store-backup-writes.test.ts";
const oldBackup = show(base, BACKUP);
const newBackup = readFileSync(join(here, BACKUP), "utf8");
const expectLines = (t: string) => t.split("\n").filter((l) => l.includes("expect("));
check(
  `${BACKUP}: its assertions are those of the base`,
  JSON.stringify(expectLines(oldBackup)) === JSON.stringify(expectLines(newBackup)),
);
for (const [what, text] of [
  ["rows written before the backup", "expect(before).toBeGreaterThan(0)"],
  ["rows written during the backup", "expect(after - before).toBeGreaterThanOrEqual(1)"],
  ["no writer error", 'expect(w.error).toBe("")'],
  ["copied rows at least the rows before", "expect(inCopy).toBeGreaterThanOrEqual(before)"],
  ["copied rows at most the rows after", "expect(inCopy).toBeLessThanOrEqual(after)"],
  ["backup integrity", "expect(integrityOk(file)).toBe(true)"],
  ["all 20000 seed rows", "n: 20000"],
] as const)
  check(`${BACKUP}: asserts ${what}`, newBackup.includes(text));

// 5 to 7: the build, the lint and the full test run.
buildAndVersion(here, "checkout");
const lint = run(here, "bash", ["scripts/lint.sh"], 900_000);
writeFileSync(join(out, "lint.txt"), lint.text);
const summary = /^lint summary: (.*)$/m.exec(lint.text)?.[1] ?? "";
const verdicts = summary.split(/\s+/).filter((s) => s !== "");
say(`lint summary: ${summary}`);
check(
  "scripts/lint.sh ends with lint passed, each check at PASS",
  lint.status === 0 &&
    lint.text.trimEnd().endsWith("lint passed") &&
    verdicts.length > 0 &&
    verdicts.every((v) => v.endsWith("=PASS")),
);
if (!existsSync(join(here, "scripts/test-run.sh"))) check("scripts/test-run.sh exists", false);
const tests = run(here, "bash", ["scripts/test-run.sh", "--all"], 1_800_000);
writeFileSync(join(out, "test-run.txt"), tests.text);
say(`scripts/test-run.sh --all: exit ${tests.status}`);
check("scripts/test-run.sh --all exits 0", tests.status === 0);
finish(failed ? "FAIL" : "PASS");
