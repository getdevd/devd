// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads its own arguments and environment.
// biome-ignore-all lint/plugin: a check script reads wall time and the tree itself.
/**
 * Real run: the tests, the role evals and the kept docs hold no value of the owner's own set-up.
 * It holds no owner value itself: it reads them from the machine config of HQ (team keys,
 * workspaces, connection and project names, key variable names, machine hosts, ssh users) and
 * from the decision files beside it. It only reads them. No model is called.
 *
 *   bun scripts/neutral-values-check.ts --out <dir> [--base <rev>] [--skip-gates]
 *       Before the merge, on this checkout:
 *       1. no file under test/, evals/ or docs/ and no tracked path holds a value that is read;
 *       2. the same scan on the base commit finds card ids, names, decision ids and paths;
 *       3. docs/messages.md has no card table;
 *       4. every path and content of test/ and evals/ differs from the base only by a recorded
 *          substitution, rename, reference change or digest update (no line may be dropped), apart
 *          from the guard test; a trial that replaces a test with a trivial one and a trial
 *          that changes an eval case each fail this comparison;
 *       5. the number of test calls (without the guard test) and of eval case files equal those
 *          of the base;
 *       6. `scripts/lint.sh` ends with `lint passed` and `scripts/test-run.sh --all` exits 0
 *          (left out with --skip-gates).
 *   bun scripts/neutral-values-check.ts --installed --out <dir>
 *       After the deploy, from this checkout (the landed commit): prints the version of the
 *       installed `devd` and whether its release tag holds the landed commit. On a scratch
 *       checkout of that tag it repeats the value scan. It runs no lint and no test, writes
 *       nothing to the store and calls no model.
 *
 * Exit 0 and `RESULT: PASS`; exit 1 and `RESULT: FAIL` when a check is not true; exit 2 and
 * `RESULT: CANNOT JUDGE` when there is no value to read, or (with --installed) when the
 * installed version does not hold the landed commit. The report is <dir>/report.txt. The report
 * names the file, the line and the kind of each hit, never the value.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Plain words that the config also holds as a name. They are not counted as owner values. */
const PLAIN = new Set([
  "hq",
  "personal",
  "sandbox",
  "local",
  "localhost",
  "devd",
  "root",
  "main",
  "test",
  "worker",
]);

export type Kind = "team key" | "name" | "decision id";
export type Value = { readonly text: string; readonly kind: Kind };

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The devd home: DEVD_HOME, else ~/.devd. */
export function devdHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DEVD_HOME !== undefined && env.DEVD_HOME !== ""
    ? env.DEVD_HOME
    : join(homedir(), ".devd");
}

const readJson = (path: string): Json => {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isObject(v) ? v : {};
  } catch {
    return {};
  }
};

/**
 * The owner values on this machine: the strings that the machine config names as a team key,
 * workspace, connection, project, key variable, host or ssh user, and each decision id of the
 * decision files. A plain word or a string of fewer than 3 characters is left out.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: reads each part of the config in one place.
export function readOwnerValues(home: string = devdHome()): Value[] {
  const config = readJson(join(home, "config.json"));
  const found = new Map<string, Value>();
  const add = (text: unknown, kind: Kind) => {
    if (typeof text !== "string") return;
    const t = text.trim();
    if (t.length < 3 || PLAIN.has(t.toLowerCase())) return;
    if (!found.has(t.toLowerCase())) found.set(t.toLowerCase(), { text: t, kind });
  };
  const addAll = (list: unknown, kind: Kind) => {
    if (Array.isArray(list)) for (const x of list) add(x, kind);
  };
  const connections = isObject(config.connections) ? config.connections : {};
  for (const [name, c] of Object.entries(connections)) {
    add(name, "name");
    if (!isObject(c)) continue;
    add(c.workspace, "name");
    add(c.team, "team key");
    add(c.api_key_env, "name");
  }
  const projects = isObject(config.projects) ? config.projects : {};
  for (const [name, p] of Object.entries(projects)) {
    add(name, "name");
    if (!isObject(p)) continue;
    add(p.tracker_project, "name");
    add(p.card_team, "team key");
    addAll(p.teams, "team key");
    if (isObject(p.owns)) addAll(p.owns.teams, "team key");
  }
  const hosts: unknown[] = [
    config.hq,
    ...Object.values(isObject(config.machines) ? config.machines : {}),
  ];
  for (const [alias] of Object.entries(isObject(config.machines) ? config.machines : {}))
    add(alias, "name");
  for (const m of hosts) {
    if (!isObject(m)) continue;
    add(m.host, "name");
    add(m.user, "name");
    if (typeof m.ssh === "string") {
      const [user, host] = m.ssh.includes("@") ? m.ssh.split("@") : [undefined, m.ssh];
      add(user, "name");
      add(host, "name");
    } else if (isObject(m.ssh)) {
      add(m.ssh.host, "name");
      add(m.ssh.user, "name");
    }
    if (isObject(m.gce))
      for (const k of ["instance", "project", "zone", "account"]) add(m.gce[k], "name");
  }
  for (const file of ["decisions.md", "decisions-archive.md"]) {
    const path = join(home, file);
    if (!existsSync(path)) continue;
    for (const m of readFileSync(path, "utf8").matchAll(
      /(?<![A-Za-z0-9])d-[0-9a-f]{8}(?![A-Za-z0-9])/gi,
    ))
      add(m[0], "decision id");
  }
  return [...found.values()];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * One regex for all values: a value is a hit when no letter or digit comes before or after it,
 * or when it follows a `\n`, `\r` or `\t` escape of a string literal. The case is ignored.
 */
export function valueMatcher(values: readonly Value[]): RegExp | null {
  if (values.length === 0) return null;
  const alts = values
    .map((v) => v.text)
    .sort((a, b) => b.length - a.length)
    .map(escapeRe)
    .join("|");
  return new RegExp(`(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt]))(?:${alts})(?![A-Za-z0-9])`, "gi");
}

/** The kind of a matched text. */
export function kindOf(values: readonly Value[], hit: string): Kind {
  return values.find((v) => v.text.toLowerCase() === hit.toLowerCase())?.kind ?? "name";
}

const GUARD = "test/unit/public/neutral-fixtures.test.ts";

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the steps of one real run, in order.
async function main(): Promise<void> {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i < 0 ? undefined : process.argv[i + 1];
  };
  const installed = process.argv.includes("--installed");
  const skipGates = process.argv.includes("--skip-gates");
  const outArg = arg("--out");
  if (outArg === undefined)
    throw new Error(
      "usage: bun scripts/neutral-values-check.ts [--installed] --out <dir> [--base <rev>] [--skip-gates]",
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
  const run = (cwd: string, cmd: string, args: string[], timeout: number) => {
    const file = join(out, `run-${++runs}.txt`);
    const fd = openSync(file, "w");
    const r = spawnSync(cmd, args, {
      cwd,
      stdio: ["ignore", fd, fd],
      detached: true,
      timeout: left(timeout),
      killSignal: "SIGKILL",
      env: process.env,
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

  const values = readOwnerValues();
  const matcher = valueMatcher(values);
  const kinds = new Map<Kind, number>();
  for (const v of values) kinds.set(v.kind, (kinds.get(v.kind) ?? 0) + 1);
  say(
    `values read from ${devdHome() === join(homedir(), ".devd") ? "~/.devd" : "DEVD_HOME"}: ${values.length} (${[...kinds].map(([k, n]) => `${n} ${k}`).join(", ")})`,
  );
  if (matcher === null) {
    say("no value to read");
    finish("CANNOT JUDGE");
  }
  const re = matcher as RegExp;

  type Hit = { where: string; line: number; kind: Kind };
  /** The hits of a text: each line that holds a value, with the kind of the first value. */
  const hitsIn = (where: string, text: string): Hit[] => {
    const found: Hit[] = [];
    text.split("\n").forEach((l, i) => {
      re.lastIndex = 0;
      const m = re.exec(l);
      if (m !== null) found.push({ where, line: i + 1, kind: kindOf(values, m[0]) });
    });
    return found;
  };
  const SCANNED = /^(test|evals|docs)\//;
  const isText = (buf: Buffer) => !buf.subarray(0, 8000).includes(0);
  /** Scans the paths of `paths` and, for the files under test/, evals/ and docs/, their content. */
  const scan = (root: string, paths: string[]) => {
    const hits: Hit[] = [];
    for (const p of paths) {
      hits.push(...hitsIn(`path ${p}`, p).map((h) => ({ ...h, line: 0 })));
      if (!SCANNED.test(p)) continue;
      const full = join(root, p);
      if (!existsSync(full) || !statSync(full).isFile()) continue;
      const buf = readFileSync(full);
      if (isText(buf)) hits.push(...hitsIn(p, buf.toString("utf8")));
    }
    return hits;
  };
  const summary = (hits: Hit[]) => {
    const by = new Map<string, number>();
    for (const h of hits) by.set(h.kind, (by.get(h.kind) ?? 0) + 1);
    const paths = hits.filter((h) => h.where.startsWith("path ")).length;
    return hits.length === 0
      ? "no line and no path"
      : `${hits.length} lines or paths (${[...by].map(([k, n]) => `${n} ${k}`).join(", ")}; ${paths} paths)`;
  };
  const showHits = (hits: Hit[], max = 40) => {
    for (const h of hits.slice(0, max))
      say(`  ${h.where}${h.line > 0 ? `:${h.line}` : ""}: ${h.kind}`);
    if (hits.length > max) say(`  ... and ${hits.length - max} more`);
  };
  const tracked = (cwd: string) =>
    mustGit(cwd, "ls-files")
      .split("\n")
      .filter((l) => l !== "");

  /** A detached checkout of a commit, with the dependencies of this tree. */
  const checkout = (name: string, rev: string) => {
    const dir = join(out, name);
    git(here, "worktree", "prune");
    mustGit(here, "worktree", "add", "--detach", dir, rev);
    symlinkSync(join(here, "node_modules"), join(dir, "node_modules"));
    return dir;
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
    const tagged =
      version !== "" && git(here, "rev-parse", "--verify", "--quiet", `${tag}^{commit}`);
    const held =
      tagged !== false &&
      tagged.status === 0 &&
      git(here, "merge-base", "--is-ancestor", commit, tag).status === 0;
    say(`release tag v${version} holds it: ${held}`);
    if (!held) finish("CANNOT JUDGE");
    const scratch = checkout("at-tag", tag);
    const paths = tracked(scratch);
    const hits = scan(scratch, paths);
    say(`tag v${version}: ${paths.length} tracked paths; scan finds ${summary(hits)}`);
    showHits(hits);
    check(
      "on the tag, no file of test/, evals/ or docs/ and no tracked path holds a value",
      hits.length === 0,
    );
    check("the run ended inside its deadline of 4 minutes", Date.now() < DEADLINE);
    finish(failed ? "FAIL" : "PASS");
  }

  // A real run on this checkout, before the merge.
  const headRev = mustGit(here, "rev-parse", "HEAD");
  const added = git(here, "log", "--diff-filter=A", "--format=%H", "--", GUARD)
    .stdout.trim()
    .split("\n")
    .filter((l) => l !== "")
    .at(-1);
  const baseRev =
    arg("--base") ??
    // After the landing the guard test is in origin/main: the base is the parent of the commit
    // that added it. Before, the base is where this branch left origin/main.
    (added !== undefined &&
    git(here, "merge-base", "--is-ancestor", added, "origin/main").status === 0
      ? mustGit(here, "rev-parse", `${added}^`)
      : mustGit(here, "merge-base", "HEAD", "origin/main"));
  say(`base commit ${baseRev.slice(0, 12)}, head ${headRev.slice(0, 12)}`);

  // 1: the checkout.
  const nowPaths = tracked(here);
  const nowHits = scan(here, nowPaths);
  say(`checkout: ${nowPaths.length} tracked paths; scan finds ${summary(nowHits)}`);
  showHits(nowHits);
  check(
    "no file of test/, evals/ or docs/ and no tracked path holds a value",
    nowHits.length === 0,
  );

  // 2: the base.
  const baseDir = join(out, "base-tree");
  mkdirSync(baseDir, { recursive: true });
  const archive = spawnSync(
    "sh",
    ["-c", `git archive ${baseRev} test evals docs | tar -x -C '${baseDir}'`],
    {
      cwd: here,
      encoding: "utf8",
      maxBuffer: 1 << 28,
    },
  );
  if (archive.status !== 0) throw new Error(`git archive: ${archive.stderr}`);
  const basePaths = mustGit(here, "ls-tree", "-r", "--name-only", baseRev)
    .split("\n")
    .filter((l) => l !== "");
  const baseHits = scan(baseDir, basePaths);
  say(`base: ${basePaths.length} tracked paths; scan finds ${summary(baseHits)}`);
  const baseKinds = new Set(baseHits.map((h) => h.kind));
  check("the same scan on the base finds team keys", baseKinds.has("team key"));
  check("the same scan on the base finds names", baseKinds.has("name"));
  check("the same scan on the base finds decision ids", baseKinds.has("decision id"));
  check(
    "the same scan on the base finds paths",
    baseHits.some((h) => h.where.startsWith("path ")),
  );

  // 3: no card table.
  const messages = readFileSync(join(here, "docs/messages.md"), "utf8");
  check("docs/messages.md has no `## Cards` table", !/^##\s+Cards\s*$/m.test(messages));

  // 4: the comparison of test/ and evals/ with the base.
  const headDir = join(out, "head-tree");
  for (const d of ["test", "evals"]) {
    for (const f of mustGit(here, "ls-files", "-z", d)
      .split("\0")
      .filter((x) => x !== "")) {
      if (!existsSync(join(here, f))) continue;
      mkdirSync(dirname(join(headDir, f)), { recursive: true });
      cpSync(join(here, f), join(headDir, f));
    }
  }
  const result = compareTrees(baseDir, headDir, re);
  say(
    `comparison with the base: ${result.paired} files, ${result.counts.substitution} substitutions (references included), ${result.counts["literal removal"]} literal removals (a dropped line is never permitted), ${result.counts.rename} renames, ${result.counts.digest} digest updates, ${result.counts["keep-list entry"]} keep-list entries`,
  );
  for (const [from, to] of result.renames) say(`  rename: ${maskValues(from, re)} -> ${to}`);
  lines.push(`records of the ${result.records.length} permitted changes (file:line: kind):`);
  for (const r of result.records) lines.push(`  ${r}`);
  for (const p of result.problems.slice(0, 40)) say(`  difference not permitted: ${p}`);
  check(
    `every difference of test/ and evals/ from the base is a permitted change (${result.problems.length} are not)`,
    result.problems.length === 0,
  );

  // The two trials: the comparison must reject each.
  const trial = (name: string, change: (dir: string) => boolean) => {
    const dir = join(out, name);
    cpSync(headDir, dir, { recursive: true });
    if (!change(dir)) return check(`trial ${name}: the trial could be set up`, false);
    const r = compareTrees(baseDir, dir, re);
    check(
      `trial ${name}: the comparison rejects it (${r.problems.length} differences not permitted)`,
      r.problems.length > 0,
    );
  };
  trial("trivial-test", (dir) => {
    const file = [...walk(dir, "test")].find(
      (f) => f.endsWith(".test.ts") && f !== GUARD && /^test\/unit\//.test(f),
    );
    if (file === undefined) return false;
    writeFileSync(
      join(dir, file),
      'import { expect, test } from "bun:test";\ntest("trivial", () => {\n  expect(1).toBe(1);\n});\n',
    );
    return true;
  });
  trial("assertion-removed", (dir) => {
    for (const f of walk(dir, "test")) {
      if (!f.endsWith(".test.ts") || f === GUARD) continue;
      const rows = readFileSync(join(dir, f), "utf8").split("\n");
      const at = rows.findIndex((r) => /^\s*expect\(.*\);$/.test(r));
      if (at < 0) continue;
      rows.splice(at, 1);
      writeFileSync(join(dir, f), rows.join("\n"));
      return true;
    }
    return false;
  });
  trial("eval-content", (dir) => {
    const file = [...walk(dir, "evals")].find((f) => /\/cases\/.*\.json$/.test(f));
    if (file === undefined) return false;
    const text = readFileSync(join(dir, file), "utf8");
    writeFileSync(join(dir, file), `${text.replace(/\}\s*$/, "")}, "unrelated": true }\n`);
    return true;
  });

  // 5: the number of test calls and of eval case files.
  const testCalls = (root: string) => {
    let n = 0;
    for (const f of walk(root, "test")) {
      if (!f.endsWith(".ts") || f === GUARD) continue;
      n += (readFileSync(join(root, f), "utf8").match(TEST_CALL) ?? []).length;
    }
    return n;
  };
  const caseFiles = (root: string) =>
    [...walk(root, "evals")].filter((f) => EVAL_CASE.test(f)).length;
  const [baseCalls, headCalls] = [testCalls(baseDir), testCalls(headDir)];
  const [baseCases, headCases] = [caseFiles(baseDir), caseFiles(headDir)];
  say(
    `test calls: base ${baseCalls}, checkout ${headCalls} (without the guard test); eval case files: base ${baseCases}, checkout ${headCases}`,
  );
  check(
    "the number of test calls in test/ equals that of the base",
    baseCalls === headCalls && baseCalls > 0,
  );
  check(
    "the number of eval case files equals that of the base",
    baseCases === headCases && baseCases > 0,
  );

  // 6: lint and the full test run.
  if (skipGates) {
    say("gates left out (--skip-gates)");
  } else {
    const lint = run(here, "bash", ["scripts/lint.sh"], 900_000);
    check(
      "`bash scripts/lint.sh` exits 0 and ends with lint passed",
      lint.status === 0 && /lint passed/.test(lint.text.trim().split("\n").slice(-3).join("\n")),
    );
    const tests = run(here, "bash", ["scripts/test-run.sh", "--all"], 1_200_000);
    check("`bash scripts/test-run.sh --all` exits 0", tests.status === 0);
  }

  finish(failed ? "FAIL" : "PASS");
}

const TEST_CALL = /(?<![\w.$])(?:test|it)(?:\.\w+(?:\([^)\n]*\))?)*\(/g;
const EVAL_CASE = /(?:\/cases\/|\/case\.json$)/;

/** The files under `root/dir`, as paths from `root`, sorted. */
function* walk(root: string, dir: string): Generator<string> {
  if (!existsSync(join(root, dir))) return;
  const entries = readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  for (const e of entries) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) yield* walk(root, rel);
    else if (e.isFile()) yield rel;
  }
}

/** A text with each value of it as `<value>`, so that a report names no value. */
const maskValues = (text: string, re: RegExp) => text.replace(re, "<value>");

/** A line that a change of this card adds to a helper of the tests, by path: a keep-list entry. */
const ADDED_LINES: Record<string, readonly string[]> = {
  "test/helpers/public-tree.ts": ['  "scripts/neutral-values-check.ts",'],
};

type Counts = Record<
  "substitution" | "literal removal" | "rename" | "digest" | "keep-list entry",
  number
>;

/**
 * What the comparison of two trees finds. Each base file pairs with the file of the same path,
 * or with the one new file whose path is the base path with each value replaced. A paired file
 * is the same, or each of its lines is the base line with each value replaced by a neutral
 * word (the same word for the same value in the whole tree), or a digest of a file that holds
 * the transformed text. A dropped line is never permitted, so a removed assertion, input or
 * case is always a difference. A file that only one side holds is a problem, except the guard test.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: pairs the paths, then the lines, in one pass.
export function compareTrees(
  baseDir: string,
  headDir: string,
  re: RegExp,
): {
  problems: string[];
  counts: Counts;
  renames: [string, string][];
  records: string[];
  paired: number;
} {
  const problems: string[] = [];
  const records: string[] = [];
  const counts: Counts = {
    substitution: 0,
    "literal removal": 0,
    rename: 0,
    digest: 0,
    "keep-list entry": 0,
  };
  const list = (root: string) => [...walk(root, "test"), ...walk(root, "evals")];
  const base = list(baseDir);
  const head = list(headDir).filter((f) => f !== GUARD);
  const headSet = new Set(head);
  const baseSet = new Set(base);
  const holds = (t: string) => {
    re.lastIndex = 0;
    return re.test(t);
  };
  const CHARS = "[A-Za-z0-9_.@:/ -]";
  /** The digests of the base files, each with the digest of the file that now holds the text. */
  const digests = new Map<string, string>();
  const HEX64 = "(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])";
  const both = new RegExp(`(?:${re.source})|(${HEX64})`, "gi");
  const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
  type Found = { text: string; digest: boolean };
  /** The regex that a head text matches when it is `text` with each value replaced. */
  const shape = (text: string) => {
    const pieces: string[] = [];
    const found: Found[] = [];
    let at = 0;
    for (const m of text.matchAll(both)) {
      const digest =
        m[0].length === 64 && /^[0-9a-f]+$/i.test(m[0]) && digests.has(m[0].toLowerCase());
      if (!digest && /^[0-9a-f]{64}$/i.test(m[0])) continue;
      pieces.push(escapeRe(text.slice(at, m.index)));
      found.push({ text: m[0].toLowerCase(), digest });
      at = (m.index ?? 0) + m[0].length;
    }
    pieces.push(escapeRe(text.slice(at)));
    const groups = found.map((f) => (f.digest ? "([0-9a-fA-F]{64})" : `(${CHARS}*?)`));
    let rx = `^${pieces[0] ?? ""}`;
    groups.forEach((g, k) => {
      rx += g + (pieces[k + 1] ?? "");
    });
    return { rx: new RegExp(`${rx}$`), found };
  };
  const hasChange = (t: string) => holds(t) || shape(t).found.length > 0;
  const learned = new Map<string, string>();
  /**
   * Checks the replacements of one match: the same value gets the same word everywhere, and a
   * digest is the digest of the file that holds the transformed text. A value that is dropped
   * inside a line is not allowed.
   */
  const learn = (
    found: Found[],
    got: readonly (string | undefined)[],
    where: string,
    kind: "path" | "line",
  ): boolean => {
    let ok = true;
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: checks one match of a value or a digest.
    found.forEach((v, i) => {
      const w = (got[i + 1] ?? "").toLowerCase();
      if (v.digest) {
        if (w !== v.text && w !== digests.get(v.text)) {
          problems.push(`${where}: a digest does not match the transformed text`);
          ok = false;
        } else if (w !== v.text) {
          counts.digest++;
          records.push(`${where}: digest update`);
        }
        return;
      }
      if (w === "") {
        problems.push(`${where}: a value is dropped inside a line`);
        ok = false;
        return;
      }
      const prior = learned.get(v.text);
      if (prior === undefined) learned.set(v.text, w);
      else if (prior !== w) {
        problems.push(`${where}: a value gets two different words`);
        ok = false;
      }
      counts.substitution++;
      records.push(`${where}: ${kind === "path" ? "path " : ""}substitution`);
    });
    return ok;
  };
  // The pairs of paths.
  const pairs: [string, string][] = [];
  const loneBase: string[] = [];
  for (const f of base) {
    if (headSet.has(f) && !holds(f)) pairs.push([f, f]);
    else loneBase.push(f);
  }
  const loneHead = head.filter((f) => !baseSet.has(f) || holds(f));
  const taken = new Set<string>();
  const renames: [string, string][] = [];
  for (const f of loneBase) {
    if (!holds(f)) {
      problems.push(`file removed: ${maskValues(f, re)}`);
      continue;
    }
    const { rx, found } = shape(f);
    const to = loneHead.filter((h) => !taken.has(h) && rx.test(h));
    const only = to[0];
    if (to.length !== 1 || only === undefined) {
      problems.push(`no single new path for ${maskValues(f, re)} (${to.length} fit)`);
      continue;
    }
    taken.add(only);
    const got = rx.exec(only) ?? [];
    if (learn(found, got, only, "path")) {
      pairs.push([f, only]);
      renames.push([f, only]);
      counts.rename++;
      records.push(`${only}: rename`);
    }
  }
  for (const h of loneHead) if (!taken.has(h)) problems.push(`file added: ${h}`);

  for (const [from, to] of pairs) {
    const a = readFileSync(join(baseDir, from));
    const b = readFileSync(join(headDir, to));
    digests.set(sha(a), sha(b));
    digests.set(sha(a.toString("utf8").trimEnd()), sha(b.toString("utf8").trimEnd()));
  }

  // The content of each pair.
  for (const [from, to] of pairs) {
    const a = readFileSync(join(baseDir, from));
    const b = readFileSync(join(headDir, to));
    if (a.equals(b)) continue;
    if (a.subarray(0, 8000).includes(0) || b.subarray(0, 8000).includes(0)) {
      problems.push(`${to}: a binary file differs`);
      continue;
    }
    const x = a.toString("utf8").split("\n");
    const y = b.toString("utf8").split("\n");
    let i = 0;
    let j = 0;
    let bad = false;
    const mismatch = (what: string) => {
      problems.push(`${to}:${j + 1}: ${what}`);
      bad = true;
    };
    while (i < x.length && j < y.length && !bad) {
      const bx = x[i] ?? "";
      const hy = y[j] ?? "";
      if (bx === hy) {
        i++;
        j++;
        continue;
      }
      if (ADDED_LINES[to]?.includes(hy) === true) {
        counts["keep-list entry"]++;
        records.push(`${to}:${j + 1}: keep-list entry`);
        j++;
        continue;
      }
      if (hasChange(bx)) {
        const { rx, found } = shape(bx);
        const m = rx.exec(hy);
        if (m !== null) {
          if (learn(found, m, `${to}:${j + 1}`, "line")) {
            i++;
            j++;
            continue;
          }
          bad = true;
          continue;
        }
      }
      mismatch("a line differs and is not a replaced value");
    }
    if (!bad) {
      for (; i < x.length; i++) {
        const bx = x[i] ?? "";
        if (bx === "" && i === x.length - 1) continue;
        mismatch("a line is removed");
      }
      if (j < y.length && !(j === y.length - 1 && y[j] === "")) mismatch("a line is added");
    }
  }
  return { problems, counts, renames, records, paired: pairs.length };
}

if (import.meta.main) await main();
