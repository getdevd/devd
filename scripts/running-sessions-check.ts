// Real run: the read of the running sessions uses the index `sessions_live_name`.
//
// usage: bun scripts/running-sessions-check.ts --out DIR [--installed] [--base REV]
//
// Makes a scratch devd home whose store holds 4,000 gone sessions, 2 running ones and 1
// unreachable one. It runs "devd sessions --cached" there; the output must list both running
// sessions. It opens the store and asks SQLite for the query plan of the query text of the head
// commit: the plan must name `sessions_live_name`. The plan of the query text in the source of
// the base commit (--base, default: the parent of the commit that added this script) must not
// name it. Both texts must return the same rows in the same order.
//
// --installed: the query text is read from the source tree of the installed `devd` (the release
// tag of its version), and "devd sessions" is the installed one. No base run. It ends with
// RESULT: CANNOT JUDGE when that release does not hold the head commit of this checkout. It reads
// and writes only its scratch folder.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
import { Database } from "bun:sqlite";
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeClock, systemClock } from "../src/core/clock.ts";
import { type NewSession, Store } from "../src/core/store.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error(
    "usage: bun scripts/running-sessions-check.ts --out DIR [--installed] [--base REV]",
  );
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
const git = (...args: string[]): string => {
  const r = sh(["git", "-C", here, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

/** The query text that `runningSessions` runs in the store source `src`. */
function queryTextOf(src: string): string | undefined {
  const named = /RUNNING_SESSIONS_SQL = `([^`]+)`/.exec(src);
  if (named?.[1] !== undefined) return named[1];
  const inline = /runningSessions\(\)[^{]*\{[^"`]*?\.query\(\s*"([^"]+)"/.exec(src);
  return inline?.[1];
}

/** The plan of a query text, as one line. */
const planOf = (db: Database, sql: string): string =>
  db
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
    .all()
    .map((r) => r.detail)
    .join("; ");

/** Tells whether the release tag of the installed `devd` holds the head commit of this checkout. */
function installedHeld(): { version: string; commit: string; held: boolean } {
  const shown = sh(["devd", "--version"], { seconds: 60 });
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = sh(["git", "-C", here, "rev-parse", "HEAD"]).out;
  if (version === "" || commit === "") return { version, commit, held: false };
  const held =
    sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`]).code ===
    0;
  return { version, commit, held };
}

/** The last group of every session id of this run, so that no other run shares a unit or a pane. */
const RUN_TAG = crypto.randomUUID().slice(-12);

/** A scratch home whose store holds 4,000 gone, 2 running and 1 unreachable session. */
function seedStore(root: string): { home: string; scratchHome: string; dbPath: string } {
  const scratchHome = join(root, "home");
  const home = join(scratchHome, ".devd");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: {},
      projects: {},
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-opus-5-5" }],
      claude_model: "worker",
      machines: { hq: { slots: 1, disk: { warning_free_gib: 1, critical_free_gib: 1 } } },
    }),
  );
  const dbPath = join(home, "devd.db");
  const res = Store.open(dbPath, new FakeClock(5_000));
  if (!res.ok) throw new Error(`cannot open the scratch store: ${res.error.kind}`);
  const store = res.value;
  const base = (n: number): Omit<NewSession, "status"> => ({
    session_id: `${String(n).padStart(8, "0")}-1111-4111-8111-${RUN_TAG}`,
    name: `eng:S-${n}`,
    role: "engineer",
    card_id: `S-${n}`,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${n}`,
    cwd: `/w/S-${n}`,
    started_at: 7_000 + n,
  });
  for (let n = 1; n <= 4000; n++) store.insertSession({ ...base(n), status: "gone" });
  store.insertSession({ ...base(4001), status: "running" });
  store.insertSession({ ...base(4002), status: "running" });
  store.insertSession({ ...base(4003), status: "running" });
  store.close();
  const db = new Database(dbPath);
  db.run("UPDATE sessions SET status = 'unreachable' WHERE name = 'eng:S-4003'");
  db.close();
  return { home, scratchHome, dbPath };
}

const devd = installed ? "devd" : "";
let devdBin = devd;
if (installed) {
  const held = installedHeld();
  say(
    `installed version: ${held.version || "(unreadable)"}; head commit ${held.commit || "(unreadable)"}`,
  );
  if (!held.held) {
    say("the release of the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
} else {
  const bin = join(out, "bin");
  mkdirSync(bin, { recursive: true });
  devdBin = join(bin, "devd");
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), devdBin], { seconds: 300 });
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
}

const seed = seedStore(join(out, "scratch"));
const counts = new Database(seed.dbPath, { readonly: true });
const tally = counts
  .query<{ status: string; n: number }, []>(
    "SELECT status, count(*) AS n FROM sessions GROUP BY status",
  )
  .all()
  .map((r) => `${r.status}=${r.n}`)
  .join(" ");
say(`scratch store: ${tally}`);

// "devd sessions" probes each live session: its systemd unit and its tmux pane. The 2 running
// sessions get a real unit and a real pane that run `sleep`; both are removed after the run.
const liveIds = [4001, 4002].map((n) => `${String(n).padStart(8, "0")}-1111-4111-8111-${RUN_TAG}`);
const stopLive = (): void => {
  for (const id of liveIds) {
    sh(["systemctl", "--user", "stop", `devd-session-${id}`], { seconds: 30 });
    sh(["tmux", "-L", `devd-${id}`, "kill-server"], { seconds: 30 });
  }
};
for (const id of liveIds) {
  const unit = sh(
    ["systemd-run", "--user", "--collect", "--quiet", `--unit=devd-session-${id}`, "sleep", "300"],
    { seconds: 30 },
  );
  const pane = sh(
    ["tmux", "-L", `devd-${id}`, "new-session", "-d", "-s", `devd-${id}`, "sleep", "300"],
    {
      seconds: 30,
    },
  );
  if (unit.code !== 0 || pane.code !== 0) {
    stopLive();
    say(`cannot start the unit or the pane of a running session: ${unit.err} ${pane.err}`);
    finish("CANNOT JUDGE");
  }
}
const listed = sh([devdBin, "sessions"], {
  env: { DEVD_HOME: seed.home, HOME: seed.scratchHome },
  seconds: 60,
});
stopLive();
say(`devd sessions: exit ${listed.code}`);
check(listed.code === 0, "devd sessions exits 0");
const stateOf = (name: string): string =>
  listed.out
    .split("\n")
    .find((l) => l.startsWith(`${name} `))
    ?.split(/\s+/)[2] ?? "(absent)";
check(
  stateOf("eng:S-4001") === "running",
  "devd sessions lists the first running session as running",
);
check(
  stateOf("eng:S-4002") === "running",
  "devd sessions lists the second running session as running",
);

// The query text of the commit under test: the installed release, or this tree.
let headSrc: string;
if (installed) {
  const tag = `v${installedHeld().version}`;
  headSrc = git("show", `${tag}:src/core/store.ts`);
} else {
  headSrc = git("show", "HEAD:src/core/store.ts");
}
const headSql = queryTextOf(headSrc);
check(headSql !== undefined, "the query text is found in the source");
const rowsOf = (db: Database, sql: string): string[] =>
  db
    .query<{ name: string }, []>(sql)
    .all()
    .map((r) => r.name);
if (headSql !== undefined) {
  const headPlan = planOf(counts, headSql);
  say(`head plan: ${headPlan}`);
  check(
    headPlan.includes("sessions_live_name"),
    "the plan of the head query names sessions_live_name",
  );
  const headRows = rowsOf(counts, headSql);
  say(`head rows: ${headRows.join(", ")}`);
  check(headRows.length === 2, "the head query returns the 2 running sessions");
  if (!installed) {
    const added = git(
      "log",
      "--diff-filter=A",
      "--format=%H",
      "--",
      "scripts/running-sessions-check.ts",
    )
      .split("\n")
      .at(-1);
    const baseRev = flag("--base") ?? git("rev-parse", `${added || "HEAD"}^`);
    say(`base commit ${baseRev}`);
    const baseSql = queryTextOf(git("show", `${baseRev}:src/core/store.ts`));
    check(baseSql !== undefined, "the query text is found in the base source");
    if (baseSql !== undefined) {
      const basePlan = planOf(counts, baseSql);
      say(`base plan: ${basePlan}`);
      check(
        !basePlan.includes("sessions_live_name"),
        "the plan of the base query does not name sessions_live_name",
      );
      check(
        JSON.stringify(rowsOf(counts, baseSql)) === JSON.stringify(headRows),
        "both texts return the same rows in the same order",
      );
    }
  }
}
counts.close();
finish(failures === 0 ? "PASS" : "FAIL");
