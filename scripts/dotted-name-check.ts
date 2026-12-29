// Real run: the origin check reads a dotted name as a file only when the repo has files with that ending.
//
// usage: bun scripts/dotted-name-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch bare origin, a clone that is the repo of a scratch devd home, and four card
// texts. The repo holds only ts and md files. The cited ts file holds the plain text review.call.
// Each card has a symptom query without "$now", so a card that passes the origin check ends with
// the "bad-symptom" refusal. `devd review spec` runs on each card; no model runs.
//   - the card with the backticked token `review.call` ends with "bad-symptom";
//   - the cards with `gone.event`, `absent.ts` and a missing name with a folder end with the origin refusal.
// The same steps with the devd of the base commit (--base, default: the parent of the commit that
// added this script) must end with the origin refusal for the card with `review.call`.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It reads and writes only its scratch folder.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { systemClock } from "../src/core/clock.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/dotted-name-check.ts --out DIR [--installed] [--base REV]");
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
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};
/** The environment of a child: the session and tool variables of the caller never reach the scratch run. */
const cleanEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)),
  );
/** One deadline for the whole run: 4 minutes 40 s. */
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
  const r = sh(["git", "-C", cwd, ...args], {
    env: {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

const CARD = "DOT-1";
const textOf = (cited: string): string => `# Event names

## Goal

Name an event.

Class of failure: a name is missing.

## Symptom

query: \`SELECT count(*) FROM events\`
today: 1

## Decided

D1 | scope: src/events.ts | topic: name | reason: the name is plain text.

## Open decisions

none

## Where the code is

* \`src/events.ts\`: ${cited}

## Acceptance criteria

C1 | kind: unit | repo: r | run: \`bun test\` | output: /tmp/dot.txt | assert: the name exists

## No real run

A unit test is the proof.
`;

/** A name with a folder, built here so that no product file names a doc that is absent. */
const SLASHED = ["docs", "gone.event"].join("/");
type Card = { name: string; cited: string; base: string; now: string };
/** The four cards: the name each cites, and the word of the refusal that it must end with. */
const CARDS: readonly Card[] = [
  { name: "review.call", cited: "`review.call`", base: "origin", now: "bad-symptom" },
  { name: "gone.event", cited: "`gone.event`", base: "origin", now: "origin" },
  { name: "absent.ts", cited: "`absent.ts`", base: "origin", now: "origin" },
  { name: SLASHED, cited: `\`${SLASHED}\``, base: "origin", now: "origin" },
];

type Seed = { home: string; scratchHome: string; repo: string };

/** A scratch devd home and a clone of a scratch bare origin that holds only ts and md files. */
function seedHome(root: string): Seed {
  const scratchHome = join(root, "home");
  const home = join(scratchHome, ".devd");
  mkdirSync(home, { recursive: true });
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "docs"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "src", "events.ts"), "export const e = emit(review.call);\n");
  writeFileSync(join(repo, "docs", "readme.md"), "# readme\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  const tracker = join(root, "tracker.json");
  writeFileSync(
    tracker,
    JSON.stringify({
      states: [
        { id: "s0", name: "Backlog" },
        { id: "s1", name: "Todo" },
        { id: "s2", name: "In Progress" },
        { id: "s3", name: "In Review" },
        { id: "s4", name: "Done" },
      ],
      projects: [{ id: "pp1", name: "proj" }],
      cards: [],
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: {
        local: {
          kind: "file",
          file: tracker,
          states: {
            backlog: "Backlog",
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: {
        proj: { repo, connection: "local", teams: ["DOT"], owns: { projects: ["proj"] } },
      },
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-opus-5-5" }],
      claude_model: "worker",
      reviewers: { spec: [{ tool: "claude", model: "worker" }] },
      machines: { hq: { slots: 1, disk: { warning_free_gib: 1, critical_free_gib: 1 } } },
    }),
  );
  writeFileSync(join(home, "decisions.md"), "# Decisions\nUse bun.\n");
  return { home, scratchHome, repo };
}

/** Builds the CLI of this tree, or of the commit `base`, into `dir/bin`. */
function build(dir: string, base: string | undefined): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  let src = here;
  if (base !== undefined) {
    src = join(dir, "base-src");
    git(here, "worktree", "add", "--detach", src, base);
    symlinkSync(join(here, "node_modules"), join(src, "node_modules"));
  }
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    cwd: src,
    seconds: 300,
  });
  if (base !== undefined) git(here, "worktree", "remove", "--force", src);
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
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

/** One phase: a scratch home, then `devd review spec` on each card; the refusal word of each. */
function phase(tag: string, base: string | undefined): Map<string, string> {
  const dir = join(out, tag);
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    PATH: `${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    DEVD_GROOM_PLATFORM: "darwin",
  };
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  const ended = new Map<string, string>();
  for (const c of CARDS) {
    const draft = join(dir, `${c.name.replace(/\W/g, "_")}.md`);
    writeFileSync(draft, textOf(c.cited));
    const r = sh([devd, "review", "spec", draft, "--card", CARD, "--project", "proj"], {
      env,
      seconds: 60,
    });
    const text = `${r.err}\n${r.out}`;
    const word = text.includes("bad-symptom")
      ? "bad-symptom"
      : text.includes("does not match origin")
        ? "origin"
        : "other";
    say(`${c.name}: exit ${r.code}, ended with ${word}`);
    if (word === "other") say(text.slice(0, 400));
    ended.set(c.name, word);
  }
  return ended;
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
  const ended = phase("installed", undefined);
  for (const c of CARDS) check(ended.get(c.name) === c.now, `${c.name} ends with ${c.now}`);
} else {
  const ended = phase("this", undefined);
  for (const c of CARDS) check(ended.get(c.name) === c.now, `${c.name} ends with ${c.now}`);
  // The default base is the parent of the commit that added this script, which holds the change.
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/dotted-name-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  say(`base commit ${base}`);
  const before = phase("base", base);
  for (const c of CARDS)
    check(before.get(c.name) === c.base, `base: ${c.name} ends with ${c.base}`);
}
finish(failures === 0 ? "PASS" : "FAIL");
