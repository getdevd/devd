// Real run: a pre-start check that already passes makes devd correct the card text by itself.
//
// usage: bun scripts/preflight-correct-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home with a scratch repo and a file tracker. A Todo card has a stored
// spec PASS and a criterion whose command already passes. A stand-in `claude` first on the path
// answers the text review and the correction: no model is called. `devd tick` runs until the card
// text changes. The scratch store must then hold the failed review of the old text with its
// finding, the corrected text, a PASS of it, a pre-start result `ready` for it, and no message to
// the tech lead. The same steps with the devd of the base commit (--base, default: the parent of
// the commit that added this script) must leave the text unchanged after the same number of ticks.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It reads and writes only its scratch folder.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
import { Database } from "bun:sqlite";
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";
import { hashOf } from "../src/tick/preflight.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error(
    "usage: bun scripts/preflight-correct-check.ts --out DIR [--installed] [--base REV]",
  );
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
    Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)),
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
  const r = sh(["git", "-C", cwd, ...args], {
    env: {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

const CARD = "CHK-1";
const textOf = (command: string): string => `# Parser tokens

## Goal

Count the tokens of a line.

The one condition: a hyphen splits a token.

## Decided

D1 | scope: src/tokens.ts | topic: hyphen | reason: a hyphen splits a token.

## Open decisions

none

## Acceptance criteria

C1 | kind: pre-merge | repo: r | run: \`${command}\` | output: /tmp/tokens.txt | assert: the token test file exists

## No real run

The count is a pure function; a unit test is the proof.
`;
const OLD_TEXT = textOf("test -f src/tokens.ts");
const NEW_TEXT = textOf("test -f test/tokens.test.ts");
const MAX_TICKS = 14;

type Seed = { home: string; scratchHome: string; tracker: string };

/** A scratch devd home, a file tracker with one Todo card and a project repo. */
function seedHome(root: string): Seed {
  const scratchHome = join(root, "home");
  const home = join(scratchHome, ".devd");
  mkdirSync(home, { recursive: true });
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "src", "tokens.ts"), "export const n = 3;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(root, "init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  git(repo, "remote", "add", "origin", join(root, "origin.git"));
  git(repo, "push", "-q", "origin", "main");
  const tracker = join(root, "tracker.json");
  const states = {
    backlog: "Backlog",
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
  };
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
      cards: [
        { id: CARD, title: "Parser tokens", state: "Todo", project: "proj", description: OLD_TEXT },
      ],
    }),
  );
  const reviewer = { alias: "reviewer", provider: "anthropic", model: "claude-opus-5-6" };
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: { local: { kind: "file", file: tracker, states } },
      projects: {
        proj: {
          repo,
          connection: "local",
          teams: ["CHK"],
          owns: { projects: ["proj"] },
          tick: { auto_spawn: false, preflight_all_paths: true },
        },
      },
      model_registry: [
        { alias: "worker", provider: "anthropic", model: "claude-opus-5-5" },
        reviewer,
      ],
      claude_model: "worker",
      reviewers: {
        decision: [{ tool: "claude", model: "reviewer" }],
        spec: [{ tool: "claude", model: "reviewer" }],
      },
      tick: { ready_floor: 5 },
      machines: { hq: { slots: 1, disk: { warning_free_gib: 1, critical_free_gib: 1 } } },
    }),
  );
  writeFileSync(join(home, "decisions.md"), "# Decisions\nUse bun.\n");
  return { home, scratchHome, tracker };
}

/** The stand-in `claude`: it answers by the schema in its arguments and calls no model. */
function writeStandIn(scratchHome: string): string {
  const bin = join(scratchHome, ".local", "bin");
  const shim = join(scratchHome, ".local", "shim");
  mkdirSync(bin, { recursive: true });
  mkdirSync(shim, { recursive: true });
  const reply = (structured: unknown): string =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      structured_output: structured,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  writeFileSync(
    join(shim, "review.out"),
    reply({
      verdict: "PASS",
      review_text: "No finding.",
      untagged_slow_criteria: [],
      real_run_criteria: [],
      long_wait_criteria: [],
      beyond_title_criteria: [],
    }),
  );
  writeFileSync(join(shim, "classify.out"), reply({ findings: [] }));
  writeFileSync(join(shim, "writer.out"), reply({ title: "Parser tokens", card_text: NEW_TEXT }));
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
shim="$(dirname "$0")/../shim"
case "$1" in
  --version | -v) echo "2.0.0 (stand-in)"; exit 0 ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0 ;;
esac
case "$*" in
  *card_text*) kind=writer ;;
  *goal_question*) kind=classify ;;
  *) kind=review ;;
esac
echo "$kind" >>"$shim/calls.log"
cat "$shim/$kind.out"
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  return bin;
}

const Row = z.record(z.string(), z.unknown());
const rows = (home: string, sql: string): Record<string, unknown>[] => {
  if (!existsSync(join(home, "devd.db"))) return [];
  const db = new Database(join(home, "devd.db"), { readonly: true });
  try {
    return db
      .query(sql)
      .all()
      .map((r) => Row.parse(r));
  } finally {
    db.close();
  }
};
const events = (home: string, kind: string): Record<string, unknown>[] =>
  rows(home, `SELECT data FROM events WHERE kind = '${kind}' ORDER BY id`).map((r) =>
    Row.parse(JSON.parse(String(r.data))),
  );

const Tracker = z.object({ cards: z.array(z.object({ description: z.string() })) });
const descriptionOf = (tracker: string): string =>
  Tracker.parse(JSON.parse(readFileSync(tracker, "utf8"))).cards[0]?.description ?? "";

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

type Ran = { ticks: number; home: string; tracker: string };

/** One phase: a scratch home, the first spec PASS, then ticks until the text changes or `limit` ticks. */
function phase(tag: string, base: string | undefined, limit: number): Ran {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const fixture = writeStandIn(seed.scratchHome);
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    PATH: `${fixture}:${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    // Each unit starts as a detached process, so no systemd is needed.
    DEVD_GROOM_PLATFORM: "darwin",
  };
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  const draft = join(dir, "draft.md");
  writeFileSync(draft, OLD_TEXT);
  const first = sh([devd, "review", "spec", draft, "--card", CARD, "--project", "proj"], {
    env,
    seconds: 90,
  });
  say(`first spec review: exit ${first.code}`);
  let ticks = 0;
  while (systemClock.now() < DEADLINE - 30_000 && ticks < limit) {
    const r = sh([devd, "tick"], { env, seconds: 90 });
    ticks += 1;
    say(`devd tick ${ticks}: exit ${r.code}${r.out === "" ? "" : `: ${r.out.slice(0, 80)}`}`);
    // Let the detached unit of this tick end before the next tick reads its result.
    sh(["sleep", "3"], { seconds: 10 });
    const changed = descriptionOf(seed.tracker) !== OLD_TEXT;
    const ready = events(seed.home, "preflight.result").some(
      (e) => e.hash === hashOf(NEW_TEXT) && e.verdict === "ready",
    );
    if (limit === MAX_TICKS && changed && ready) break;
  }
  return { ticks, home: seed.home, tracker: seed.tracker };
}

/** What the scratch store of this tree holds after the ticks. */
function judgeThis(ran: Ran): void {
  const { home, tracker } = ran;
  const reviews = rows(
    home,
    "SELECT round, verdict, reply, draft FROM spec_reviews ORDER BY round",
  );
  const failed = reviews.filter((r) => r.verdict === "FAIL");
  const results = events(home, "preflight.result");
  const toLead = rows(home, "SELECT message_kind FROM messages WHERE \"to\" LIKE 'tl:%'");
  say(`ticks: ${ran.ticks}`);
  say(`reviews: ${reviews.map((r) => `${String(r.round)}:${String(r.verdict)}`).join(", ")}`);
  say(`preflight results: ${results.map((r) => String(r.verdict)).join(", ")}`);
  say(`messages to the tech lead: ${toLead.length}`);
  check(failed.length === 1, "the store holds one failed review");
  check(
    failed[0]?.draft === OLD_TEXT && String(failed[0]?.reply).includes("criterion 1"),
    "the failed review is of the old text and its finding names criterion 1",
  );
  check(descriptionOf(tracker) === NEW_TEXT, "the card text in the tracker is the corrected text");
  check(
    reviews.some((r) => r.verdict === "PASS" && r.draft === NEW_TEXT),
    "the corrected text has a PASS",
  );
  check(
    results.some((r) => r.hash === hashOf(NEW_TEXT) && r.verdict === "ready"),
    "the corrected text has a pre-start result ready",
  );
  check(toLead.length === 0, "no message to the tech lead exists");
}

/** What the scratch store of the base build holds after the same number of ticks. */
function judgeBase(ran: Ran, wanted: number): void {
  const toLead = rows(ran.home, "SELECT message_kind FROM messages WHERE \"to\" LIKE 'tl:%'");
  say(`ticks: ${ran.ticks}`);
  say(
    `messages to the tech lead: ${toLead.map((m) => String(m.message_kind)).join(", ") || "(none)"}`,
  );
  check(
    ran.ticks === wanted,
    `the base run made the same number of ticks (${ran.ticks} of ${wanted})`,
  );
  check(descriptionOf(ran.tracker) === OLD_TEXT, "the base build leaves the card text unchanged");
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
  judgeThis(phase("installed", undefined, MAX_TICKS));
} else {
  const ran = phase("this", undefined, MAX_TICKS);
  judgeThis(ran);
  // The default base is the parent of the commit that added this script, which holds the change.
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/preflight-correct-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  judgeBase(phase("base", base, ran.ticks), ran.ticks);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
