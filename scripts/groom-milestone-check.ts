// Real run of the groom: a project with a milestone set picks a card of any milestone in the set.
//
// usage: bun scripts/groom-milestone-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home with a file tracker that holds two open milestones, One and Two, and an
// unreviewed Backlog card in Two. The milestone set holds only Two (`devd milestone add`). A
// stand-in takes the place of the model tools: no model is called. `devd tick` runs a few times.
// The scratch store must then hold a groom pick of the card. The same steps with the devd of the
// base commit (--base, default: the parent of the commit that added this script) must hold none,
// because that build tests the card against the first open milestone, One.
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
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error("usage: bun scripts/groom-milestone-check.ts --out DIR [--installed] [--base REV]");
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
const live: { kill: () => unknown }[] = [];
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  for (const child of live) {
    try {
      child.kill();
    } catch {
      // The child has already exited.
    }
  }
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
  // Each child is bounded by the time that is left, with 10 s of kill grace inside the deadline.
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

const MODEL = "claude-opus-5-5";
const CARD = "CHK-1";
const CARD_TEXT = `# Parser tokens

## Goal

Count the tokens of a line.

The one condition: a hyphen splits a token.

## Acceptance criteria

C1 | kind: unit | repo: r | run: \`bun test test/tokens.test.ts\` | output: /tmp/tokens.txt | assert: a-b c has 2 tokens

## No real run

The count is a pure function; a unit test is the proof.
`;
const TICKS = 4;

type Seed = { home: string; scratchHome: string };

/** A scratch devd home, a file tracker with milestones One and Two and an open card in each, the one in Two in the Backlog. */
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
  // The spec review fetches origin.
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
      milestones: {
        pp1: [
          { id: "m1", name: "One", sortOrder: 1 },
          { id: "m2", name: "Two", sortOrder: 2 },
        ],
      },
      // The file tracker lists a milestone as open while it holds an open card: the card in
      // progress keeps One open and first.
      cards: [
        {
          id: "CHK-0",
          title: "Work in One",
          state: "In Progress",
          project: "proj",
          milestone: "One",
        },
        {
          id: CARD,
          title: "Parser tokens",
          state: "Backlog",
          project: "proj",
          milestone: "Two",
          description: CARD_TEXT,
        },
      ],
    }),
  );
  const reviewer = { alias: "reviewer", provider: "anthropic", model: "claude-opus-5-6" };
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: { local: { kind: "file", file: tracker, states } },
      projects: {
        proj: { repo, connection: "local", teams: ["TEAM"], owns: { projects: ["proj"] } },
      },
      model_registry: [{ alias: "worker", provider: "anthropic", model: MODEL }, reviewer],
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
  return { home, scratchHome };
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

/** Puts stand-in model tools first on the path of the scratch home; returns their folder. */
function standIns(scratchHome: string): string {
  const fixture = join(scratchHome, ".local", "bin");
  mkdirSync(fixture, { recursive: true });
  mkdirSync(join(scratchHome, ".local", "shim"), { recursive: true });
  // A real tool on the path of the caller would make a model call.
  for (const tool of ["claude", "codex"]) {
    copyFileSync(join(here, "test", "fixtures", "provider-shim", tool), join(fixture, tool));
    chmodSync(join(fixture, tool), 0o755);
    writeFileSync(join(scratchHome, ".local", "shim", `control.${tool}`), "print limit 120\n");
  }
  return fixture;
}

/** Runs `devd tick` up to TICKS times; the run with a pick expected stops at the first pick. */
function runTicks(
  devd: string,
  env: Record<string, string>,
  home: string,
  expectPick: boolean,
): { ticks: number; clean: number } {
  let ticks = 0;
  let clean = 0;
  for (let i = 0; i < TICKS; i++) {
    const r = sh([devd, "tick"], { env, seconds: 90 });
    ticks += 1;
    if (r.code === 0) clean += 1;
    say(`devd tick ${ticks}: exit ${r.code}${r.out === "" ? "" : `: ${r.out.slice(0, 80)}`}`);
    // Let the detached unit of this tick end before the next tick reads its result.
    sh(["sleep", "3"], { seconds: 10 });
    if (expectPick && picksOf(home).length > 0) break;
  }
  return { ticks, clean };
}

/** One phase: a scratch home with the milestone set Two, then a few ticks. */
function phase(tag: string, base: string | undefined, expectPick: boolean): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const fixture = standIns(seed.scratchHome);
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    PATH: `${fixture}:${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    // The unit starts as a detached process, so no systemd is needed.
    DEVD_GROOM_PLATFORM: "darwin",
  };
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  const set = sh([devd, "milestone", "add", "Two", "--project", "proj"], { env, seconds: 60 });
  say(`devd milestone add Two: exit ${set.code}`);
  check(set.code === 0, "the milestone set holds Two");
  const { ticks, clean } = runTicks(devd, env, seed.home, expectPick);
  const picks = picksOf(seed.home);
  // The negative control proves nothing when its ticks failed or did not finish.
  const finished = events(seed.home, "tick.run").length;
  check(
    clean === ticks && finished >= ticks,
    `each of ${ticks} ticks exited 0 and the store holds ${finished} finished tick runs`,
  );
  say(`ticks: ${ticks}`);
  say(`groom picks of ${CARD}: ${picks.length}`);
  check(
    expectPick ? picks.length > 0 : picks.length === 0,
    expectPick
      ? `the store holds a groom pick of ${CARD}`
      : `the base build holds no groom pick of ${CARD}`,
  );
}

/** The groom picks of the card in the scratch store. */
const picksOf = (home: string): Record<string, unknown>[] =>
  events(home, "groom.step").filter((e) => e.step === "pick" && e.card === CARD);

if (installed) {
  const held = installedHeld();
  say(
    `installed version: ${held.version || "(unreadable)"}; head commit ${held.commit || "(unreadable)"}`,
  );
  if (!held.held) {
    say("the release of the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
  phase("installed", undefined, true);
} else {
  phase("this", undefined, true);
  // The default base is the parent of the commit that added this script, which holds the change.
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/groom-milestone-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  phase("base", base, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
