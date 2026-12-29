// Real run of the stall check: a card that is Done for devd opens no stall blocker.
//
// usage: bun scripts/stall-done-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home with a file tracker and two cards, both In Progress in the tracker.
// CHK-1 is Done in the store; CHK-2 is in progress there. Both get a stall mark from 2 hours
// before, so the run needs no wait. `devd tick` runs 3 times. The store must then hold no stall
// blocker for CHK-1 and one open stall blocker for CHK-2. The same steps with the devd of the
// base commit (--base, default: the parent of the commit that added this script) must give CHK-1
// a stall blocker that closed with "card is Done".
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout. It reads and writes only its scratch folder.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
import { Database } from "bun:sqlite";
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { FakeClock, systemClock } from "../src/core/clock.ts";
import { cardKey } from "../src/core/ids.ts";
import { Store } from "../src/core/store.ts";
import { observeStall } from "../src/tick/blocker.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error("usage: bun scripts/stall-done-check.ts --out DIR [--installed] [--base REV]");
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
  // No global or system Git config, signing or hooks of the caller reach the scratch repository.
  const r = sh(
    ["git", "-C", cwd, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    {
      env: {
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    },
  );
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

const DONE_CARD = "CHK-1";
const LIVE_CARD = "CHK-2";
const HOUR = 3_600_000;
const TICKS = 3;

/** A scratch devd home, a file tracker with two In Progress cards and a project repo. */
function seedHome(root: string): { home: string; scratchHome: string } {
  const scratchHome = join(root, "home");
  const home = join(scratchHome, ".devd");
  mkdirSync(home, { recursive: true });
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const tracker = join(root, "tracker.json");
  const states = {
    backlog: "Backlog",
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
  };
  const card = (id: string) => ({
    id,
    title: `Card ${id}`,
    state: "In Progress",
    project: "proj",
    description: "# Card\n\n## Goal\n\nA goal.\n",
  });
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
      cards: [card(DONE_CARD), card(LIVE_CARD)],
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: { local: { kind: "file", file: tracker, states } },
      projects: {
        proj: { repo, connection: "local", teams: ["CHK"] },
      },
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-opus-5-5" }],
      claude_model: "worker",
    }),
  );
  writeFileSync(join(home, "decisions.md"), "# Decisions\nUse bun.\n");
  return { home, scratchHome };
}

/** Stores the stages of the two cards and a stall mark from 2 hours before for each. */
function seedStore(home: string): void {
  const clock = new FakeClock(systemClock.now() - 2 * HOUR);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) {
    say("cannot open the scratch store");
    finish("FAIL");
    return;
  }
  const store = opened.value;
  const done = cardKey("file-local", DONE_CARD);
  const live = cardKey("file-local", LIVE_CARD);
  store.setCardStage(done, "todo", "done", "stall-done-check");
  store.setCardStage(live, "todo", "in_progress", "stall-done-check");
  store.beginPass("proj");
  // The mark is `stage|newest session progress`; no session exists, so the progress is 0.
  observeStall(store, "proj", done, "done|0");
  observeStall(store, "proj", live, "in_progress|0");
  store.endPass("proj");
  store.close();
}

const Row = z.record(z.string(), z.unknown());
const rows = (home: string, sql: string): Record<string, unknown>[] => {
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

/** One phase: a scratch home with two old stall marks, then `devd tick` three times. */
function phase(tag: string, base: string | undefined, expectFixed: boolean): void {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const devd = installed ? "devd" : join(bin, "devd");
  const seed = seedHome(join(dir, "scratch"));
  seedStore(seed.home);
  const env = {
    DEVD_HOME: seed.home,
    HOME: seed.scratchHome,
    PATH: `${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    DEVD_GROOM_PLATFORM: "darwin",
  };
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  let clean = 0;
  for (let i = 1; i <= TICKS; i++) {
    const r = sh([devd, "tick"], { env, seconds: 90 });
    if (r.code === 0) clean += 1;
    say(`devd tick ${i}: exit ${r.code}${r.out === "" ? "" : `: ${r.out.slice(0, 80)}`}`);
  }
  const done = cardKey("file-local", DONE_CARD);
  const live = cardKey("file-local", LIVE_CARD);
  const opened = rows(seed.home, "SELECT card, state FROM blockers WHERE cause = 'stall'");
  const closedDone = rows(seed.home, "SELECT data FROM events WHERE kind = 'blocker.closed'")
    .map((r) => Row.parse(JSON.parse(String(r.data))))
    .filter((e) => e.card === done && e.fact === "card is Done");
  const openedDone = rows(seed.home, "SELECT data FROM events WHERE kind = 'blocker.opened'")
    .map((r) => Row.parse(JSON.parse(String(r.data))))
    .filter((e) => e.card === done);
  say(
    `stall blockers in the store: ${opened.map((b) => `${String(b.card)} (${String(b.state)})`).join(", ") || "(none)"}`,
  );
  say(
    `blockers opened for ${DONE_CARD}: ${openedDone.length}; closed with "card is Done": ${closedDone.length}`,
  );
  if (!expectFixed) {
    check(
      closedDone.length >= 1,
      `the base build opens a stall blocker for ${DONE_CARD} and closes it with "card is Done"`,
    );
    return;
  }
  check(clean === TICKS, `devd tick ran ${TICKS} times and each run exited 0 (${clean})`);
  check(
    opened.every((b) => b.card !== done) && openedDone.length === 0,
    `the store holds no stall blocker for ${DONE_CARD}`,
  );
  check(
    opened.filter((b) => b.card === live && b.state === "open").length === 1,
    `${LIVE_CARD} has one open stall blocker`,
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
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/stall-done-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  phase("base", base, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
