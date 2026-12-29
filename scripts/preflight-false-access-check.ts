// Real run: a number in free check output is no missing access, and a closed request frees its card.
//
// usage: bun scripts/preflight-false-access-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home with a scratch repo and a file tracker with two Todo cards that have a
// passed text review (a stand-in `claude` answers: no model is called). The check of the first
// prints a test name with the number 401 and ends with code 1. The check of the second ends with
// code 78 and no name. After real `devd tick` passes the first must have the stored result `ready`
// and no owner request, and the second one request. After `devd owner-need close` of that request
// the next passes must not hold the second card for it. The same steps with the devd of the base
// commit (--base, default: the parent of the commit that added this script) must give the first
// card a request for the access 401.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It reads and writes only its scratch folder.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
import { Database } from "bun:sqlite";
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";
import { hashSessionSecret } from "../src/sessions/secret.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error(
    "usage: bun scripts/preflight-false-access-check.ts --out DIR [--installed] [--base REV]",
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

const A = "CHK-1";
const B = "CHK-2";
const textOf = (command: string): string => `# Token check

## Goal

Count the tokens of a line.

The one condition: a hyphen splits a token.

## Decided

D1 | scope: src/tokens.ts | topic: hyphen | reason: a hyphen splits a token.

## Open decisions

none

## Acceptance criteria

C1 | kind: pre-merge | repo: r | run: \`${command}\` | output: /tmp/tokens.txt | assert: the check ends

## No real run

The count is a pure function; a unit test is the proof.
`;
const TEXT_A = textOf("echo 'test: returns 401 for a guest' >&2; exit 1");
const TEXT_B = textOf("exit 78");
const TICKS = 6;

type Seed = { home: string; scratchHome: string };

/** A scratch devd home, a file tracker with two Todo cards and a project repo. */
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
        { id: A, title: "Token check one", state: "Todo", project: "proj", description: TEXT_A },
        { id: B, title: "Token check two", state: "Todo", project: "proj", description: TEXT_B },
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
      machines: { hq: { slots: 2, disk: { warning_free_gib: 1, critical_free_gib: 1 } } },
    }),
  );
  writeFileSync(join(home, "decisions.md"), "# Decisions\nUse bun.\n");
  return { home, scratchHome };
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

  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
shim="$(dirname "$0")/../shim"
case "$1" in
  --version | -v) echo "2.0.0 (stand-in)"; exit 0 ;;
  auth) echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0 ;;
esac
case "$*" in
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

const resultOf = (home: string, card: string): string[] =>
  events(home, "preflight.result")
    .filter((e) => e.card === card)
    .map((e) => String(e.verdict));
const needsOf = (home: string, card: string): Record<string, unknown>[] =>
  events(home, "owner_need.added").filter((e) => e.card === card);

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

/** Adds the chief of staff as a session of the scratch store, so that its close of a request counts. */
function addChief(home: string, secret: string): void {
  const db = new Database(join(home, "devd.db"));
  try {
    db.query(
      "INSERT INTO sessions (session_id, name, role, machine, runtime, handle, cwd, status, started_at, secret_hash) VALUES ('chief-1', 'chief', 'em', 'hq', 'claude', 'chief', '/', 'running', 1, $hash)",
    ).run({ $hash: hashSessionSecret(secret) });
  } finally {
    db.close();
  }
}

type Ran = { home: string };

/** One phase: a scratch home, a spec PASS for each card, then ticks, a close and more ticks. */
function phase(tag: string, base: string | undefined, close: boolean): Ran {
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
  const cards: [string, string][] = [
    [A, TEXT_A],
    [B, TEXT_B],
  ];
  for (const [id, text] of cards) {
    const draft = join(dir, `${id}.md`);
    writeFileSync(draft, text);
    const r = sh([devd, "review", "spec", draft, "--card", id, "--project", "proj"], {
      env,
      seconds: 90,
    });
    say(`spec review of ${id}: exit ${r.code}`);
  }
  const ticks = (n: number): void => {
    for (let i = 1; i <= n && systemClock.now() < DEADLINE - 30_000; i++) {
      const r = sh([devd, "tick"], { env, seconds: 90 });
      say(`devd tick: exit ${r.code}`);
      // Let the detached unit of this tick end before the next tick reads its result.
      sh(["sleep", "3"], { seconds: 10 });
    }
  };
  ticks(TICKS);
  if (close) {
    const need = needsOf(seed.home, B)[0];
    check(need !== undefined, `the second card has one request (${needsOf(seed.home, B).length})`);
    const id = rows(seed.home, "SELECT id FROM events WHERE kind = 'owner_need.added' ORDER BY id")
      .map((r) => Number(r.id))
      .at(-1);
    if (id !== undefined) {
      addChief(seed.home, "scratch-secret");
      const r = sh([devd, "owner-need", "close", String(id), "--reason", "no access is missing"], {
        env: { ...env, DEVD_SESSION_ID: "chief-1", DEVD_SESSION_SECRET: "scratch-secret" },
        seconds: 60,
      });
      say(`devd owner-need close ${id}: exit ${r.code}`);
    }
    ticks(TICKS);
  }
  return { home: seed.home };
}

/** What the scratch store of this tree holds. */
function judgeThis(ran: Ran): void {
  const { home } = ran;
  say(`first card results: ${resultOf(home, A).join(", ")}; requests: ${needsOf(home, A).length}`);
  say(`second card results: ${resultOf(home, B).join(", ")}; requests: ${needsOf(home, B).length}`);
  check(resultOf(home, A).includes("ready"), "the first card has the stored result ready");
  check(needsOf(home, A).length === 0, "the first card has no owner request");
  check(needsOf(home, B).length === 1, "the second card has one request");
  const started = events(home, "preflight.started").filter((e) => e.card === B).length;
  check(started === 1, `the checks of the second card ran once (${started})`);
  check(
    events(home, "preflight.granted").length === 0,
    "no grant is stored for the closed request",
  );
  // A held card is not started for its park or its check; a freed one waits only for a slot.
  const reasons = events(home, "tick.not-started")
    .filter((e) => e.card === B)
    .map((e) => String(e.reason));
  say(`second card not-started reasons: ${reasons.join(", ")}`);
  check(
    reasons.includes("park") && reasons.at(-1) === "slots",
    "the newest reason of the second card after the close is slots, not park or preflight",
  );
  const unmet = rows(
    home,
    "SELECT id FROM events WHERE kind = 'owner_need.added' AND id NOT IN (SELECT json_extract(data, '$.need') FROM events WHERE kind IN ('owner_need.met', 'owner_need.closed'))",
  );
  check(unmet.length === 0, "no request is open after the close");
}

/** What the scratch store of the base build holds. */
function judgeBase(ran: Ran): void {
  const found = needsOf(ran.home, A);
  say(
    `base first card requests: ${found.map((n) => JSON.stringify(n.keys ?? n.what)).join(" | ")}`,
  );
  check(
    found.length > 0 && JSON.stringify(found).includes("401"),
    "the base build asks for the access 401 for the first card",
  );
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
  judgeThis(phase("installed", undefined, true));
} else {
  judgeThis(phase("this", undefined, true));
  // The default base is the parent of the commit that added this script, which holds the change.
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/preflight-false-access-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  judgeBase(phase("base", base, false));
}
finish(failures.length === 0 ? "PASS" : "FAIL");
