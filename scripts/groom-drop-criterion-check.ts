// Real run of the groom: a correction removes a criterion and the rest are numbered again.
//
// usage: bun scripts/groom-drop-criterion-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home with a scratch repo and a file tracker, and puts a stand-in `claude`
// first on the path: no model is called. A Backlog card of three criteria has a failed text review
// with one finding that asks to remove C2. The stand-in writer deletes the C2 line and leaves the
// gap. `devd tick` runs until the first writer round is stored. The saved text must hold two
// criteria, C1 and C2, and the new C2 must have the words of the old C3. The same steps with the
// devd of the base commit (--base, default: the parent of the commit that added this script) must
// save no text.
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
  readdirSync,
  readFileSync,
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
  console.error(
    "usage: bun scripts/groom-drop-criterion-check.ts --out DIR [--installed] [--base REV]",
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
C2 | kind: unit | repo: r | run: \`bun test test/odd.test.ts\` | output: /tmp/odd.txt | assert: (new script) the file test/odd.test.ts counts a tab as a token
C3 | kind: unit | repo: r | run: \`bun test test/more.test.ts\` | output: /tmp/more.txt | assert: (new script) the file test/more.test.ts counts an empty line as 0 tokens

## Open decisions

none
`;
/** The words of the old C3, written out again here and not read back from the text. */
const OLD_C3_WORDS = "(new script) the file test/more.test.ts counts an empty line as 0 tokens";
const STAND_IN = `#!/usr/bin/env bun
// The stand-in claude: the review fails with one finding that asks to remove C2; the writer
// deletes the C2 line and leaves the gap.
const args = process.argv.slice(2);
if (args[0] === "--version" || args[0] === "-v") { console.log("2.0.0 (stand-in)"); process.exit(0); }
if (args[0] === "auth") { console.log('{"loggedIn":true,"authMethod":"claude.ai"}'); process.exit(0); }
const prompt = await Bun.stdin.text();
const between = (a: string, b: string): string => {
  const i = prompt.indexOf(a);
  if (i < 0) return "";
  const j = prompt.indexOf(b, i + a.length);
  return prompt.slice(i + a.length, j < 0 ? undefined : j);
};
let result = "";
let structured: unknown = {};
if (prompt.includes("You rewrite one devd card")) {
  const text = between("## Card text\\n", "\\n\\n## Findings\\n")
    .split("\\n")
    .filter((l) => !l.startsWith("C2 |"))
    .join("\\n");
  structured = { title: between("## Title\\n", "\\n\\n## Card text").trim(), card_text: text };
  result = "ok";
} else if (prompt.includes("List it as one entry")) {
  structured = { findings: [{ finding: "C2 checks a case that no one needs; remove C2.", kind: "flaw" }] };
  result = "ok";
} else {
  result = "FAIL";
  structured = {
    verdict: "FAIL",
    review_text: "VERDICT: FAIL\\n- [high] C2 checks a case that no one needs; remove C2.",
    untagged_slow_criteria: [],
    real_run_criteria: [],
    long_wait_criteria: [],
    beyond_title_criteria: [],
  };
}
if (args.includes("stream-json")) console.log('{"type":"system","subtype":"init","tools":[],"mcp_servers":[]}');
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, structured_output: structured, usage: { input_tokens: 1, output_tokens: 1 } }));
`;
const MAX_TICKS = 25;

type Seed = { home: string; scratchHome: string };

/** A scratch devd home, a file tracker with one Backlog card and a project repo. */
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
      cards: [
        {
          id: CARD,
          title: "Parser tokens",
          state: "Backlog",
          project: "proj",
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

/**
 * Waits until each unit that a tick started has written its result, at most 10 s. A tick starts
 * the review, the classifier and the writer as detached processes and reads their results on a
 * later tick, so the next tick has nothing to read before they end: only a real process shows it.
 */
function settle(home: string): void {
  const groom = join(home, "groom");
  const until = systemClock.now() + 10_000;
  while (systemClock.now() < until) {
    const units = existsSync(groom) ? readdirSync(groom) : [];
    const open = units.filter(
      (u) => existsSync(join(groom, u, "input.json")) && !existsSync(join(groom, u, "result.json")),
    );
    if (open.length === 0) return;
    sh(["sleep", "0.1"], { seconds: 5 });
  }
}

/** One phase: ticks until the first writer round is stored. */
function phase(tag: string, base: string | undefined, expectSaved: boolean): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  const fixture = join(seed.scratchHome, ".local", "bin");
  mkdirSync(fixture, { recursive: true });
  mkdirSync(join(seed.scratchHome, ".local", "shim"), { recursive: true });
  const impl = join(seed.scratchHome, ".local", "stand-in.ts");
  writeFileSync(impl, STAND_IN);
  const wrapper = `#!/bin/sh\nexec ${process.execPath} ${impl} "$@"\n`;
  writeFileSync(join(fixture, "claude"), wrapper);
  chmodSync(join(fixture, "claude"), 0o755);
  // The reviewer falls back to `codex` when `claude` fails, so it is a stand-in as well.
  copyFileSync(join(here, "test", "fixtures", "provider-shim", "codex"), join(fixture, "codex"));
  chmodSync(join(fixture, "codex"), 0o755);
  writeFileSync(join(seed.scratchHome, ".local", "shim", "control.codex"), "print limit 120\n");
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    PATH: `${fixture}:${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    DEVD_GROOM_PLATFORM: "darwin",
  };
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  let ticks = 0;
  const end = Math.min(systemClock.now() + 200_000, DEADLINE - 30_000);
  while (systemClock.now() < end && ticks < MAX_TICKS) {
    const r = sh([devd, "tick"], { env, seconds: 90 });
    ticks += 1;
    say(`devd tick ${ticks}: exit ${r.code}${r.out === "" ? "" : `: ${r.out.slice(0, 80)}`}`);
    settle(seed.home);
    if (events(seed.home, "groom.step").some((e) => e.step === "write")) break;
  }
  judge(seed.home, join(dir, "scratch", "tracker.json"), ticks, expectSaved);
}

/** The description of the card in the scratch file tracker. */
const trackerText = (file: string): string => {
  const Tracker = z.object({
    cards: z.array(z.object({ id: z.string(), description: z.string() })),
  });
  const card = Tracker.parse(JSON.parse(readFileSync(file, "utf8"))).cards.find(
    (c) => c.id === CARD,
  );
  return card?.description ?? "";
};

const lineOf = (text: string, id: string): string =>
  text.split("\n").find((l) => l.startsWith(`${id} |`)) ?? "(absent)";

/** What the scratch store holds after the ticks. */
function judge(home: string, tracker: string, ticks: number, expectSaved: boolean): void {
  const steps = events(home, "groom.step");
  const write = steps.find((e) => e.step === "write");
  const saves = steps.filter((e) => e.step === "save");
  say(`ticks: ${ticks}`);
  say(`first writer round: ${write === undefined ? "(none)" : `check: ${String(write.check)}`}`);
  if (write !== undefined) {
    say(`writer output C1: ${lineOf(String(write.output_text), "C1")}`);
    say(`writer output C2: ${lineOf(String(write.output_text), "C2")}`);
    say(`writer output C3: ${lineOf(String(write.output_text), "C3")}`);
  }
  const saved = saves[0] === undefined ? undefined : String(saves[0].text);
  say(`saved texts: ${saves.length}`);
  if (saved !== undefined) {
    say(`saved C1: ${lineOf(saved, "C1")}`);
    say(`saved C2: ${lineOf(saved, "C2")}`);
    say(`saved C3: ${lineOf(saved, "C3")}`);
  }
  check(write !== undefined, "a writer round is stored");
  if (!expectSaved) {
    check(saves.length === 0, "the base build saves no text");
    return;
  }
  check(write?.check === "passed", "the first round passed the checks");
  check(
    saved !== undefined && lineOf(saved, "C1").includes("a-b c has 2 tokens"),
    "the saved text has C1",
  );
  check(
    saved !== undefined && lineOf(saved, "C2").endsWith(`assert: ${OLD_C3_WORDS}`),
    "the saved C2 has the words of the old C3",
  );
  check(saved !== undefined && lineOf(saved, "C3") === "(absent)", "the saved text has no C3");
  // The tracker itself holds the corrected card, whatever the event says.
  const held = trackerText(tracker);
  say(`tracker criteria: ${held.split("\n").filter((l) => /^C\d+ \|/.test(l)).length}`);
  check(
    held
      .split("\n")
      .filter((l) => /^C\d+ \|/.test(l))
      .map((l) => l.slice(0, 2))
      .join(",") === "C1,C2" && lineOf(held, "C2").endsWith(`assert: ${OLD_C3_WORDS}`),
    "the tracker holds the card with C1 and C2, and C2 has the words of the old C3",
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
    "scripts/groom-drop-criterion-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  phase("base", base, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
