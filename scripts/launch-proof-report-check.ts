// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads real files and wall time.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * A real run of the launch proof report. Each case makes a scratch devd home, fills its store
 * through the store code of devd, and runs `scripts/launch-proof-report.ts` on it. One window
 * passes. For each rule of the report one window breaks that rule only. The report must end with
 * `RESULT: PASS` and exit 0 for the first, and with `RESULT: FAIL`, exit 1 and the name of its
 * own rule alone for each of the others. The store file must not change in a report run. No model
 * is called and no live store is read.
 *   bun scripts/launch-proof-report-check.ts --out <dir>
 *   bun scripts/launch-proof-report-check.ts --installed --out <dir>
 * --installed: the same cases, then the `devd` on PATH writes a usage-limit hold and two hook
 * prompts (a typed one and a task notification) into one more scratch store; the report must
 * count the hold and the typed prompt, and not the task notification.
 * Writes `report.txt` in the folder. Last line: RESULT: PASS or RESULT: FAIL. Exit 0 or 1.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Store } from "../src/core/store.ts";
import {
  CASES,
  type Case,
  FROM,
  fill,
  MILESTONE,
  SetClock,
  TO,
} from "../test/helpers/launch-proof-window.ts";
import { RULES } from "./launch-proof-report.ts";

const MIN = 60_000;
const H = 60 * MIN;

/** The hash of a file; a missing or empty file is "none" (a read opens an empty log). */
const sha = (path: string): string => {
  const bytes = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  return bytes.length === 0 ? "none" : createHash("sha256").update(bytes).digest("hex");
};

/** The hash of the store file and its log, the two files a write would change. */
const storeHash = (home: string): string =>
  `${sha(join(home, "devd.db"))}/${sha(join(home, "devd.db-wal"))}`;

const iso = (t: number): string => new Date(t).toISOString();

/** Fills a scratch store for a case and closes it. */
export function makeHome(home: string, c: Case): void {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const clock = new SetClock();
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(`cannot open the scratch store: ${JSON.stringify(opened.error)}`);
  try {
    fill(opened.value, clock, c.tweak);
  } finally {
    opened.value.close();
  }
}

type Run = { readonly status: number | null; readonly out: string; readonly err: string };

/** The real report script on a scratch home. */
function runReport(home: string, from: number, to: number, count: number): Run {
  const script = resolve(import.meta.dir, "launch-proof-report.ts");
  const r = spawnSync(
    process.execPath,
    [
      script,
      "--milestone",
      MILESTONE,
      "--from",
      iso(from),
      "--to",
      iso(to),
      "--count",
      String(count),
      "--out",
      join(home, "report.txt"),
    ],
    {
      encoding: "utf8",
      timeout: 120_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", DEVD_HOME: home },
    },
  );
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const lastLine = (text: string): string => text.trimEnd().split("\n").at(-1) ?? "";
const failingRules = (text: string): string => /^Failing rules: (.*)$/m.exec(text)?.[1] ?? "";

/** The problems of one report against the case; none when it is as the case expects. */
export function problemsOf(c: Case, run: Run, same: boolean): string[] {
  const problems: string[] = [];
  if (!same) problems.push("the store file changed in a report run");
  const wantStatus = c.rule === null ? 0 : 1;
  if (run.status !== wantStatus) problems.push(`exit ${run.status}, wanted ${wantStatus}`);
  const want = c.rule === null ? "RESULT: PASS" : "RESULT: FAIL";
  if (lastLine(run.out) !== want) problems.push(`last line is "${lastLine(run.out)}"`);
  if (c.rule === null) {
    for (const figure of [
      "AGX-1  Done  tokens 415  minutes to merge 120.0  review rounds 1",
      "AGX-2  Done  tokens 415  minutes to merge 240.0  review rounds 1",
      "Issues counted: 2 of 2",
      "Total tokens: 850 (issues 830, sessions with no card 20)",
      "Usage-limit holds: 2",
      "Minutes held: 40.0",
    ])
      if (!run.out.includes(figure)) problems.push(`the report lacks "${figure}"`);
    if (failingRules(run.out) !== "") problems.push("a passing report names a failing rule");
  } else if (failingRules(run.out) !== c.rule) {
    problems.push(`failing rules are "${failingRules(run.out)}", wanted "${c.rule}"`);
  }
  return problems;
}

/** A hook prompt as Claude Code writes it to the hook's stdin. */
const hookInput = (session: string, prompt: string): string =>
  JSON.stringify({
    session_id: session,
    cwd: "/w",
    hook_event_name: "UserPromptSubmit",
    prompt,
  });

/**
 * Whether the release tag of the installed `devd` holds the commit of the checkout: held, not
 * held, or unknown (no version, no commit or no such tag). It reads the tags the checkout already
 * has and writes nothing there: the run writes only its scratch folder.
 */
function installedHolds(checkout: string, versionText: string): "held" | "not held" | "unknown" {
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: checkout, encoding: "utf8", timeout: 120_000 });
  const version = versionText.trim().split(/\s+/)[0] ?? "";
  const commit = git("rev-parse", "HEAD").stdout.trim();
  const tag = `refs/tags/v${version}`;
  if (version === "" || !/^[0-9a-f]{40}$/.test(commit)) return "unknown";
  if (git("rev-parse", "--verify", "--quiet", `${tag}^{commit}`).status !== 0) return "unknown";
  return git("merge-base", "--is-ancestor", commit, tag).status === 0 ? "held" : "not held";
}

/** The installed `devd` writes a hold and two hook prompts; the report counts the hold and one prompt. */
function installedCase(out: string, say: (l: string) => void): string[] {
  const home = join(out, "installed");
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", DEVD_HOME: home };
  const run = (args: string[], extra: Record<string, string> = {}, input?: string) =>
    spawnSync("devd", args, {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...env, ...extra },
      ...(input === undefined ? {} : { input }),
    });
  const problems: string[] = [];
  const version = run(["--version"]);
  say(`installed devd: ${version.stdout.split("\n")[0] ?? ""} (exit ${version.status})`);
  const holds = installedHolds(resolve(import.meta.dir, ".."), version.stdout);
  say(`installed devd holds the commit of this checkout: ${holds}`);
  if (holds !== "held") problems.push(`the installed devd does not hold this commit (${holds})`);
  const from = Date.now() - MIN;
  const until = new Date(Date.now() + 2 * H).toISOString();
  const held = run(["limit", "set", "claude", "--until", until]);
  if (held.status !== 0) problems.push(`devd limit set exited ${held.status}`);
  const who = { DEVD_SESSION_ID: "s-hook", DEVD_ROLE: "engineer", DEVD_CARD: "AGX-9" };
  for (const prompt of [
    "please change the plan",
    "<task-notification>a job ended</task-notification>",
  ]) {
    const r = run(["hook", "UserPromptSubmit"], who, hookInput("s-hook", prompt));
    if (r.status !== 0) problems.push(`devd hook exited ${r.status}`);
  }
  const to = Date.now() + 3 * H;
  const report = runReport(home, from, to, 20);
  say(`installed report exit ${report.status}`);
  const prompts = (report.out.match(/a prompt of a person/g) ?? []).length;
  if (prompts !== 1) problems.push(`the report counts ${prompts} prompts, wanted 1`);
  if (!report.out.includes("Usage-limit holds: 1"))
    problems.push("the report does not count the hold");
  if (!/^Minutes held: (?!0\.0)/m.test(report.out))
    problems.push("the report shows no minutes held");
  return problems;
}

/** Runs every case of the report; returns how many failed. */
function runCases(out: string, say: (l: string) => void): number {
  let failures = 0;
  for (const c of CASES) {
    const home = join(out, c.name);
    makeHome(home, c);
    const before = storeHash(home);
    const run = runReport(home, FROM, c.to ?? TO, c.count ?? 2);
    const problems = problemsOf(c, run, before === storeHash(home));
    say(`case ${c.name}: ${problems.length === 0 ? "ok" : `FAIL ${problems.join("; ")}`}`);
    if (problems.length > 0) failures += 1;
  }
  const covered = RULES.filter((r) => CASES.some((c) => c.rule === r)).length;
  say(`rules covered: ${covered} of ${RULES.length}`);
  return failures + (covered === RULES.length ? 0 : 1);
}

function main(argv: readonly string[]): number {
  const outArg = argv.indexOf("--out") < 0 ? undefined : argv[argv.indexOf("--out") + 1];
  if (outArg === undefined) {
    console.error("usage: bun scripts/launch-proof-report-check.ts [--installed] --out <dir>");
    return 2;
  }
  const out = resolve(outArg);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const lines: string[] = [];
  const say = (l: string): void => {
    lines.push(l);
    console.log(l);
  };
  let failures = runCases(out, say);
  if (argv.includes("--installed")) {
    const problems = installedCase(out, say);
    say(`case installed: ${problems.length === 0 ? "ok" : `FAIL ${problems.join("; ")}`}`);
    if (problems.length > 0) failures += 1;
  }
  say(`RESULT: ${failures === 0 ? "PASS" : "FAIL"}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  return failures === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
