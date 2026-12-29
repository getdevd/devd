// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script waits on wall time.
// biome-ignore-all lint/plugin: a check script reads wall time and the shim log itself.
/**
 * One scripted run of the whole limit hold on one machine, with a simulated limit and no person.
 * Each run uses a scratch devd home with a file tracker, the provider shim of
 * test/fixtures/provider-shim and no `hq` in the config. The tmux sockets of the sessions are named
 * by session id in the default socket folder, because devd gives a session no TMUX_TMPDIR. A transient
 * systemd user timer with a unit name of its own runs `devd poll` for the scratch home. After the
 * set-up the timer starts every Engineer. The script writes the control files of the shim, reads
 * the store and the log, runs `devd limit`, runs one `devd review spec` as demand, and ends one
 * session in run 3. No model is called.
 *   run 1  claude only, known reset: two sessions show the limit and go quiet; a restart of the
 *          timer; no model or input line until the end of the hold; then one line to each session.
 *   run 2  claude only, unknown reset: one probe, `probe-ok`, one line to each session.
 *   run 3  both providers: a real spawn of the third card starts on codex while claude is held; the
 *          ended session is not resumed during the hold and resumes after it.
 *   bun scripts/limit-hold-chain-check.ts --out <dir> [--base REV]   this tree, then run 1 at the base
 *   bun scripts/limit-hold-chain-check.ts --installed --out <dir>    the `devd` on PATH (after deploy)
 * --base REV: the revision of the base run (default tag v0.9.1194, the release before the holds). It does
 * run 1 with the CLI of that revision, which must end with RESULT: FAIL: a model call is made during the
 * limit and no hold is stored.
 * --only 1|2|3: one run of the tree (a check of the script itself, not a proof).
 * Last line: RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit 0, 1, 2.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { runningEngineers } from "../test/helpers/running-engineers";

/** Tells whether the release tag of the installed `devd` holds a commit (held, not held, unknown). */

export type Holds = "held" | "not held" | "unknown";

type InstalledHolds = { version: string; commit: string; held: Holds };

function installedHolds(
  checkout: string,
  opts: { devd?: string; commit?: string; fetch?: boolean } = {},
): InstalledHolds {
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: checkout, encoding: "utf8", timeout: 120_000 });
  const shown = spawnSync(opts.devd ?? "devd", ["--version"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const version = shown.status === 0 ? (shown.stdout.trim().split(/\s+/)[0] ?? "") : "";
  if (opts.fetch === true) git("fetch", "--quiet", "--tags", "origin");
  const head = opts.commit ?? git("rev-parse", "HEAD").stdout.trim();
  const commit = /^[0-9a-f]{40}$/.test(head) ? head : "";
  if (version === "" || commit === "") return { version, commit, held: "unknown" };
  const tag = `refs/tags/v${version}`;
  if (git("rev-parse", "--verify", "--quiet", `${tag}^{commit}`).status !== 0) {
    return { version, commit, held: "unknown" };
  }
  const held = git("merge-base", "--is-ancestor", commit, tag).status === 0;
  return { version, commit, held: held ? "held" : "not held" };
}

const DEFAULT_BASE = "v0.9.1194";
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const installed = argv.includes("--installed");
const baseRev = flag("--base-only");
const baseChoice = flag("--base") ?? DEFAULT_BASE;
const only = flag("--only");
const outArg = flag("--out");
if (outArg === undefined) {
  console.error(
    "usage: bun scripts/limit-hold-chain-check.ts [--installed] [--base REV] --out <dir>",
  );
  process.exit(2);
}
const out = resolve(outArg);
const here = resolve(import.meta.dir, "..");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const now = () => Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const lines: string[] = [];
const say = (l: string) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${l}`;
  lines.push(line);
  console.log(line);
};
const cleanups: (() => void)[] = [];
/** The worlds of the runs that are not yet torn down. */
const worlds: World[] = [];
/** Ends what the run started: its timers, sessions and tmux servers, last first. */
function cleanUp(): void {
  for (const c of cleanups.splice(0).reverse()) {
    try {
      c();
    } catch {
      // a clean-up that fails leaves a scratch folder, not a wrong result
    }
  }
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(sig, () => {
    cleanUp();
    process.exit(2);
  });
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  // The last line has no time before it.
  lines.push(`RESULT: ${result}`);
  console.log(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  cleanUp();
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failures = 0;
/** One read: one line with `ok` or `FAILED`. */
const read = (ok: boolean, what: string): boolean => {
  say(`${ok ? "ok    " : "FAILED"} ${what}`);
  if (!ok) failures++;
  return ok;
};
/** A step that cannot run: the run stops and its result is FAIL. */
class StepError extends Error {}

type Out = { status: number; stdout: string; stderr: string };
const sh = (
  cmd: string,
  args: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number } = {},
): Out => {
  const seconds = o.seconds ?? 120;
  const r = spawnSync("timeout", ["-k", "10", String(seconds), cmd, ...args], {
    cwd: o.cwd ?? here,
    // The calls act as an operator of a scratch home, never as this Engineer.
    env:
      o.env ??
      Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("DEVD_"))),
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
  };
};
const must = (r: Out, what: string): string => {
  if (r.status !== 0) throw new StepError(`${what} failed (${r.status}): ${r.stderr || r.stdout}`);
  return r.stdout;
};
const git = (cwd: string, ...args: string[]) =>
  must(
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd }),
    `git ${args[0]}`,
  );

/** Polls `fn` until it returns a truthy value or `ms` pass. */
async function waitFor<T>(fn: () => T | Promise<T>, ms: number, step = 1000): Promise<T | null> {
  const end = now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (now() >= end) return null;
    await sleep(step);
  }
}

const CARD_TEXT =
  "## Goal\n\nx\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n\n## Files\n\nsrc/a/x.ts\n";

type Cli = { devd: string; tree: string };
type Providers = "claude" | "both";
type World = {
  name: string;
  root: string;
  dh: string;
  home: string;
  bin: string;
  repo: string;
  tracker: string;
  path: string;
  env: Record<string, string>;
  cli: Cli;
  seed: string;
  unitBase: string;
  timers: number;
  units: string[];
  providers: Providers;
};

const registry = [
  { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
  { alias: "opus", provider: "anthropic", model: "claude-opus-5-5" },
  { alias: "cx-mid", provider: "openai", model: "gpt-6", runner: "codex" },
  { alias: "cx-high", provider: "openai", model: "gpt-6-max", runner: "codex" },
];
const tiers = {
  low: { anthropic: "sonnet", openai: "cx-mid" },
  mid: { anthropic: "sonnet", openai: "cx-mid" },
  high: { anthropic: "opus", openai: "cx-high" },
};

type TrackerCard = { id: string; state: string };
const STATES = [
  ["s0", "Backlog", "backlog"],
  ["s1", "Todo", "unstarted"],
  ["s2", "In Progress", "started"],
  ["s3", "In Review", "started"],
  ["s4", "Done", "completed"],
];
/** Writes the file tracker: each card with its state; the text is the same for all. */
function writeTracker(w: World, cards: TrackerCard[]): void {
  writeFileSync(
    w.tracker,
    JSON.stringify({
      states: STATES.map(([id, name, type]) => ({ id, name, type })),
      projects: [{ id: "pp", name: "p1" }],
      cards: cards.map((c) => ({
        id: c.id,
        title: `Card ${c.id}`,
        project: "p1",
        state: c.state,
        description: CARD_TEXT,
      })),
    }),
  );
}

/** The seed of the store, written by the Store of the tree under test: the text and a spec PASS of each card. */
const SEED = `import { join } from "node:path";
const [tree, db, cardsJson] = process.argv.slice(2);
const { Store } = await import(join(tree, "src/core/store.ts"));
const { systemClock: clock } = await import(join(tree, "src/core/clock.ts"));
const { specPass } = await import(join(tree, "test/helpers/spec-pass.ts"));
const o = Store.open(db, clock);
if (!o.ok) throw new Error("store");
const s = o.value;
for (const id of JSON.parse(cardsJson)) {
  const title = "Card " + id;
  s.saveCardText({ card_id: id, connection: "c", title, description: ${JSON.stringify(CARD_TEXT)}, saved_at: clock.now() });
  for (const k of [id, "file-c_" + id]) specPass(s, k, ${JSON.stringify(CARD_TEXT)}, title);
}
s.close();
`;

const SYSTEM_PATH = "/usr/bin:/bin";

/** A scratch world: devd home, shim folder, repo with an origin, tracker, config. */
function seedWorld(
  name: string,
  cli: Cli,
  providers: Providers,
  o: { probeMinutes: number; legacy?: boolean },
): World {
  const root = join(out, name);
  const home = join(root, "home");
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dh, "shim"), { recursive: true });
  const tools = providers === "both" ? ["claude", "codex"] : ["claude"];
  for (const t of tools) {
    copyFileSync(join(here, "test/fixtures/provider-shim", t), join(bin, t));
    chmodSync(join(bin, t), 0o755);
  }
  // Tools that devd asks the version of before it starts work. They are not providers.
  for (const t of ["gitleaks", "shellcheck", "gh"]) {
    writeFileSync(join(bin, t), "#!/bin/sh\necho 1.0.0\n");
    chmodSync(join(bin, t), 0o755);
  }
  // A detached call runs the devd on PATH, so it is the CLI under test.
  symlinkSync(cli.devd, join(bin, "devd"));
  const origin = join(root, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  const repo = join(root, "repo");
  git(root, "clone", "-q", origin, repo);
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(join(repo, "f"), "x");
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "r.xml",
      default_branch: "main",
    }),
  );
  git(repo, "checkout", "-q", "-B", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  git(repo, "push", "-q", "origin", "main");
  const tracker = join(root, "tracker.json");
  const config: Record<string, unknown> = {
    claude_model: providers === "both" ? "sonnet" : "claude-sonnet-5-5",
    reviewers: { default: [{ tool: "claude" }] },
    connections: {
      c: {
        kind: "file",
        file: tracker,
        states: {
          ready: "Todo",
          in_progress: "In Progress",
          in_review: "In Review",
          done: "Done",
          backlog: "Backlog",
        },
      },
    },
    projects: {
      p1: { repo, connection: "c", teams: ["LCH"], owns: { projects: ["pp"] } },
    },
    tick: {
      auto_spawn: true,
      start_without_tl: true,
      ready_floor: 5,
      // The old release does not know this key.
      ...(o.legacy === true ? {} : { limit_probe_minutes: o.probeMinutes }),
    },
    // The scratch home holds no real data, so a low line keeps a nearly full host from pausing the
    // tick. The old release does not know this key.
    ...(o.legacy === true ? {} : { disk: { warning_free_gib: 2, critical_free_gib: 1 } }),
    // One machine, standalone: no `machines` and no `hq`. Run 3 lists codex on `hq` (set below).
    maxEngineers: 3,
    // The box ledger of the machine: three Engineers at once, two claude and the third on codex.
    ...(providers === "both" ? { engineer_slots: 3 } : {}),
    ...(providers === "both"
      ? {
          model_registry: registry,
          tiers,
          max_tier: "high",
          engineer_runners: { codex: { home: join(root, "codex-home") } },
          // One machine that lists codex and no other machine (the hold switch needs a machine that lists it).
          machines: { hq: { slots: 3, engineer_runners: ["codex"] } },
        }
      : {}),
  };
  if (providers === "both") mkdirSync(join(root, "codex-home"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dh, "config.json"), JSON.stringify(config));
  const path = `${bin}:${SYSTEM_PATH}`;
  const env: Record<string, string> = {
    HOME: home,
    DEVD_HOME: dh,
    PATH: path,
    TZ: "UTC",
    LANG: "C.UTF-8",
    USER: process.env.USER ?? "u",
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`,
    DEVD_GROOM_PLATFORM: "darwin",
    DEVD_ALLOW_SOURCE_MIGRATION: "1",
  };
  const w: World = {
    name,
    root,
    dh,
    home,
    bin,
    repo,
    tracker,
    path,
    env,
    cli,
    seed: join(root, "seed.ts"),
    unitBase: `devd-limit-chain-${process.pid}-${name}`,
    timers: 0,
    units: [],
    providers,
  };
  writeFileSync(w.seed, SEED);
  worlds.push(w);
  return w;
}

/** The store of the scratch home, read-only. */
function query<T>(w: World, sql: string, ...params: (string | number)[]): T[] {
  const file = join(w.dh, "devd.db");
  if (!existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 10000");
    return db.query<T, (string | number)[]>(sql).all(...params);
  } catch (e) {
    if (String(e).includes("no such table")) return [];
    throw e;
  } finally {
    db.close();
  }
}
type Ev = { id: number; at: number; data: Record<string, unknown> };
const events = (w: World, kind: string): Ev[] =>
  query<{ id: number; at: number; data: string }>(
    w,
    "SELECT id, at, data FROM events WHERE kind = ? ORDER BY id",
    kind,
  ).map((r) => ({ id: r.id, at: r.at, data: JSON.parse(r.data) as Record<string, unknown> }));
const maxEventId = (w: World): number =>
  query<{ n: number | null }>(w, "SELECT MAX(id) AS n FROM events")[0]?.n ?? 0;

type Row = {
  session_id: string;
  name: string;
  card_id: string | null;
  status: string;
  handle: string;
};
const engineers = (w: World): Row[] =>
  query<Row>(
    w,
    "SELECT session_id, name, card_id, status, handle FROM sessions WHERE role = 'engineer' ORDER BY started_at",
  );
const running = (w: World): Row[] => runningEngineers(engineers(w));

/** The lines of the shim log: epoch ms, tool, mode, kind, arguments, session id. */
type Call = { at: number; tool: string; mode: string; kind: string; args: string; sid: string };
function calls(w: World): Call[] {
  const file = join(w.dh, "shim", "calls.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const [at = "0", tool = "", mode = "", kind = "", args = "", sid = ""] = l.split("\t");
      return { at: Number(at), tool, mode, kind, args, sid };
    });
}
const control = (w: World, tool: string, text: string): void =>
  writeFileSync(join(w.dh, "shim", `control.${tool}`), `${text}\n`);

const tmuxIn = (w: World, args: string[]): Out =>
  sh("tmux", args, { env: { PATH: SYSTEM_PATH, HOME: w.home }, seconds: 20 });
const paneOf = (w: World, sid: string): string =>
  tmuxIn(w, ["-L", `devd-${sid}`, "capture-pane", "-p", "-t", `devd-${sid}`]).stdout;
const LIMIT_TEXT = /hit your limit|usage limit reached/i;

const devd = (w: World, args: string[], seconds = 120): Out =>
  sh(join(w.bin, "devd"), args, { cwd: w.repo, env: w.env, seconds });

/** The reset that a pane prints ("resets 3:45pm (UTC)"), after the time `since`, by hand. */
function resetOfPane(text: string, since: number): number {
  const m = /resets (\d{1,2})(?::(\d{2}))?(am|pm) \(UTC\)/.exec(text);
  if (m === null) return Number.NaN;
  const day = new Date(since);
  const hour = (Number(m[1]) % 12) + (m[3] === "pm" ? 12 : 0);
  const at = Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    hour,
    Number(m[2] ?? 0),
  );
  return at <= since ? at + 86_400_000 : at;
}

const iso = (ms: number) => (Number.isFinite(ms) ? new Date(ms).toISOString() : "unknown");

/** Starts the transient timer of this world: `devd poll` runs a little after, and then 15 s after each run ends. */
function startTimer(w: World): string {
  w.timers++;
  const unit = `${w.unitBase}-t${w.timers}`;
  w.units.push(unit);
  const env = Object.entries(w.env).map(([k, v]) => `--setenv=${k}=${v}`);
  must(
    sh(
      "systemd-run",
      [
        "--user",
        `--unit=${unit}`,
        "--collect",
        "--on-active=1s",
        "--on-unit-inactive=15s",
        "-p",
        "Type=oneshot",
        "-p",
        "KillMode=process",
        `--working-directory=${w.repo}`,
        ...env,
        join(w.bin, "devd"),
        "poll",
      ],
      { env: { PATH: SYSTEM_PATH, XDG_RUNTIME_DIR: w.env.XDG_RUNTIME_DIR ?? "", HOME: w.home } },
    ),
    "systemd-run of the timer",
  );
  return unit;
}
const systemctl = (...args: string[]) =>
  sh("systemctl", ["--user", ...args], {
    env: { PATH: SYSTEM_PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "" },
    seconds: 60,
  });
function stopTimer(unit: string): void {
  systemctl("stop", `${unit}.timer`, `${unit}.service`);
}

/** The free bytes of the first `tick_disk_pause` line of the log of the scratch home, or null. */
function diskPause(w: World): number | null {
  const log = join(w.dh, "devd.log");
  if (!existsSync(log)) return null;
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (!line.includes("tick_disk_pause")) continue;
    const m = /"free_bytes":(\d+)/.exec(line);
    return m ? Number(m[1]) : 0;
  }
  return null;
}

/** Ends what a world started: its timers, its sessions, its tmux servers. */
function teardown(w: World): void {
  for (const u of w.units) stopTimer(u);
  for (const r of engineers(w)) {
    systemctl("stop", `devd-session-${r.session_id}`);
    tmuxIn(w, ["-L", `devd-${r.session_id}`, "kill-server"]);
  }
}

/** Store rows that no run may leave: a failed launch, a resume refusal, a blocker, an owner need. */
function badRows(w: World): string[] {
  const kinds = ["tick.launch-stop", "tick.error", "session.resume-refused"];
  const marks = kinds.map(() => "?").join(",");
  const rows = query<{ kind: string }>(
    w,
    `SELECT kind FROM events WHERE kind IN (${marks}) OR kind LIKE 'blocker.%' OR kind = 'owner_need.added'
       OR (kind IN ('tick.launch', 'tick.start-attempt') AND data LIKE '%"ok":false%')`,
    ...kinds,
  ).map((r) => r.kind);
  const backoff = query<{ n: number }>(w, "SELECT COUNT(*) AS n FROM resume_backoff")[0]?.n ?? 0;
  return backoff > 0 ? [...rows, `resume_backoff x${backoff}`] : rows;
}

type Facts = Record<string, number | string | boolean>;

/** The search path holds the shim of each provider the run uses, and no other `claude` or `codex`. */
function readSearchPath(w: World): void {
  const claudeOnPath = Bun.which("claude", { PATH: w.path });
  const codexOnPath = Bun.which("codex", { PATH: w.path });
  read(
    claudeOnPath === join(w.bin, "claude"),
    `${w.name}: the claude on the search path is the shim (${claudeOnPath})`,
  );
  read(
    w.providers === "both" ? codexOnPath === join(w.bin, "codex") : codexOnPath === null,
    `${w.name}: the codex on the search path is ${w.providers === "both" ? "the shim" : "none"} (${codexOnPath})`,
  );
}

/** One real spawn on `hq` for each card. A poll pass may hold the sessions lock: a refused spawn is tried again. */
async function spawnAll(w: World, cards: string[]): Promise<boolean> {
  let all = true;
  for (const card of cards) {
    let started = false;
    for (let attempt = 1; attempt <= 12; attempt++) {
      const r = devd(w, [
        "spawn",
        "engineer",
        "--card",
        card,
        "--project",
        "p1",
        "--machine",
        "hq",
      ]);
      const first = (r.stderr || r.stdout).split("\n")[0]?.slice(0, 160) ?? "";
      say(`${w.name}: devd spawn engineer for ${card} on hq: exit ${r.status} ${first}`);
      if (r.status === 0) {
        started = true;
        break;
      }
      await sleep(10_000);
    }
    all = all && started;
  }
  return all;
}

/** The common start of a run: the world, the cards, the seed, the timer, two Engineers. */
async function startRun(
  w: World,
  ready: string[],
  how: "timer" | "spawn" = "timer",
): Promise<{ timer: string; sessions: Row[] } | null> {
  writeTracker(
    w,
    ready.map((id) => ({ id, state: "Todo" })),
  );
  must(
    sh(process.execPath, [w.seed, w.cli.tree, join(w.dh, "devd.db"), JSON.stringify(ALL_CARDS)]),
    "seed",
  );
  readSearchPath(w);
  const timer = startTimer(w);
  say(`${w.name}: timer ${timer} started`);
  // On a machine list the tick takes no Engineer of `hq`: a real spawn starts each one.
  if (how === "spawn") await spawnAll(w, ready);
  const two = await waitFor(() => (running(w).length >= ready.length ? running(w) : null), 180_000);
  if (two === null) {
    say(`${w.name}: the timer started ${running(w).length} of ${ready.length} Engineers`);
    return null;
  }
  const prompts = await waitFor(() => two.every((r) => /❯/.test(paneOf(w, r.session_id))), 60_000);
  read(prompts !== null, `${w.name}: ${two.length} sessions run and show the input box`);
  if (prompts === null)
    for (const r of two) say(`${w.name}: pane of ${r.name}:\n${paneOf(w, r.session_id)}`);
  return { timer, sessions: two };
}

// The demand card LCH-4 and the Backlog card LCH-5 get no spec PASS: the review of LCH-4 must reach the provider.
const ALL_CARDS = ["LCH-1", "LCH-2", "LCH-3"];

const RESET_MINUTES = 5;
const GROOM_CARD = "LCH-5";

/** Builds the CLI of this tree, or of the revision `rev`. */
function build(to: string, rev?: string): Cli {
  mkdirSync(to, { recursive: true });
  let tree = here;
  if (rev !== undefined) {
    tree = join(to, "src");
    must(
      sh("git", ["worktree", "add", "--detach", tree, rev], { cwd: here }),
      `checkout of ${rev}`,
    );
    symlinkSync(join(here, "node_modules"), join(tree, "node_modules"));
    cleanups.push(() => sh("git", ["worktree", "remove", "--force", tree], { cwd: here }));
  }
  const binary = join(to, "devd");
  const r = sh(process.execPath, ["build", "--compile", "src/cli/main.ts", "--outfile", binary], {
    cwd: tree,
    seconds: 600,
  });
  if (r.status !== 0) {
    say(`cannot build the CLI${rev ? ` at ${rev}` : ""}: ${r.stderr.slice(0, 300)}`);
    return finish("CANNOT JUDGE");
  }
  return { devd: binary, tree };
}

// ---- run 1 -----------------------------------------------------------------------------------

/** Run 1: claude only, known reset. With `isBase`, only the start and the limit, as facts. */
async function run1(cli: Cli, isBase: boolean): Promise<Facts> {
  const w = seedWorld(isBase ? "base" : "run1", cli, "claude", {
    probeMinutes: 1,
    legacy: isBase,
  });
  cleanups.push(() => teardown(w));
  const facts: Facts = {};
  const started = await startRun(w, ["LCH-1", "LCH-2"]);
  if (started === null) {
    read(false, `${w.name}: the timer started two Engineers`);
    return facts;
  }
  let timer = started.timer;
  const { sessions } = started;
  facts.started = sessions.length;
  const modelsBefore = calls(w).filter((c) => c.kind === "model").length;
  // The limit: both sessions show it, and the shim says when it ends.
  const limitAt = now();
  control(w, "claude", `session pane-limit ${RESET_MINUTES}`);
  const shown = await waitFor(
    () => sessions.every((r) => LIMIT_TEXT.test(paneOf(w, r.session_id))),
    30_000,
  );
  facts.limited = shown !== null ? sessions.length : 0;
  read(shown !== null, `${w.name}: both panes show the limit`);
  const reset = resetOfPane(paneOf(w, sessions[0]?.session_id ?? ""), limitAt);
  say(`${w.name}: the pane prints a reset at ${iso(reset)}`);
  const moreCards = () =>
    // The third card, the card for the demand and the Backlog card.
    writeTracker(w, [
      { id: "LCH-1", state: "In Progress" },
      { id: "LCH-2", state: "In Progress" },
      { id: "LCH-3", state: "Todo" },
      { id: "LCH-4", state: "Todo" },
      { id: GROOM_CARD, state: "Backlog" },
    ]);
  if (isBase) {
    moreCards();
    return await baseFacts(w, facts, modelsBefore, limitAt);
  }
  // A poll pass takes up to a minute, so the tick may need a few passes to see the limit.
  const held = await waitFor(() => events(w, "provider.held")[0] ?? null, 240_000);
  moreCards();
  const holds = events(w, "provider.held");
  // Each quiet session that shows the limit renews the same hold: one tool and one reset.
  read(
    held !== null &&
      holds.every((h) => h.data.tool === "claude" && h.data.until === holds[0]?.data.until),
    `${w.name}: the store holds one hold for claude (${holds.length} record(s))`,
  );
  const until = Number(holds[0]?.data.until);
  read(until === reset, `${w.name}: the stored reset ${iso(until)} is the printed one`);
  const storedAt = holds[0]?.at ?? now();
  const holdEnd = until + 60_000;
  read(running(w).length === 2, `${w.name}: both sessions stay running (${running(w).length})`);
  // The demand: a spec review is refused with exit 6.
  const spec = devd(w, ["review", "spec", "--card", "LCH-4", "--project", "p1"], 180);
  read(
    spec.status === 6,
    `${w.name}: devd review spec of the fourth card exits 6 (${spec.status})`,
  );
  // Restart: the timer and its running service stop; the sessions stay; a new timer starts.
  const idBefore = maxEventId(w);
  stopTimer(timer);
  const sessionsKept = running(w).length === 2;
  const timer2 = startTimer(w);
  timer = timer2;
  say(`${w.name}: devd restarted (timer ${timer2}) while the hold is active`);
  read(sessionsKept, `${w.name}: the restart left both sessions running`);
  const tick = await waitFor(
    () => events(w, "tick.run").find((e) => e.id > idBefore) ?? null,
    90_000,
  );
  read(tick !== null, `${w.name}: the store gets a new tick run after the restart`);
  const limitList = devd(w, ["limit"]);
  read(
    limitList.stdout.includes("claude") && limitList.stdout.includes(iso(until)),
    `${w.name}: devd limit shows the same reset ${iso(until)}`,
  );
  const skipped = await waitFor(
    () =>
      events(w, "tick.start-skipped").find(
        (e) => e.id > idBefore && e.data.card === "LCH-3" && e.data.reason === "provider-held",
      ) ?? null,
    150_000,
  );
  read(skipped !== null, `${w.name}: the third card has a skipped start with reason provider-held`);
  // The hold: nothing starts and no model is called until its end.
  const groomStarts = () => events(w, "groom.state").map((e) => Number(e.data.started_at));
  await waitFor(() => new Set(groomStarts()).size >= 2 || now() > holdEnd - 5000, holdEnd - now());
  const collected = new Set(groomStarts()).size - 1;
  const lastGroom = events(w, "groom.state").at(-1);
  const early = now() < holdEnd;
  // The log is read after the end of the hold, so an early release is in the snapshot.
  while (now() < holdEnd + 1000) await sleep(1000);
  const during = calls(w).filter(
    (c) => c.at >= storedAt && c.at < holdEnd && (c.kind === "model" || c.kind === "input"),
  );
  read(
    during.length === 0,
    `${w.name}: no model or input line from the stored hold to the end of the hold (${during.length})`,
  );
  read(
    early &&
      collected >= 1 &&
      Number(lastGroom?.data.failures) === 0 &&
      stateOf(w, GROOM_CARD) === "Backlog",
    `${w.name}: the groom collected ${collected} unit(s) with 0 failures and the Backlog card stays in Backlog`,
  );
  // The end of the hold: the provider is back; each session reads one line; the third card starts.
  control(w, "claude", "session ok");
  const nudged = await waitFor(
    () => sessions.every((r) => inputsOf(w, r.session_id, holdEnd).length >= 1),
    120_000,
  );
  await sleep(20_000);
  for (const r of sessions) {
    const got = inputsOf(w, r.session_id, holdEnd);
    read(
      nudged !== null && got.length === 1 && namesGoOn(w, r, got[0]),
      `${w.name}: session ${r.name} reads exactly one line that tells it to go on (${got.length})`,
    );
  }
  const third = await waitFor(
    () => running(w).find((r) => r.card_id === "file-c_LCH-3") ?? null,
    120_000,
  );
  read(third !== null, `${w.name}: the third card gets one Engineer`);
  read(
    engineers(w).filter((r) => r.card_id === "file-c_LCH-3").length === 1,
    `${w.name}: the third card has exactly one Engineer`,
  );
  const bad = badRows(w);
  read(
    bad.length === 0,
    `${w.name}: no failed launch, resume refusal, blocker or owner need (${bad.join(",")})`,
  );
  const pause = diskPause(w);
  if (pause !== null) {
    say(`${w.name}: the tick paused for the disk: ${pause} bytes free`);
    finish("CANNOT JUDGE");
  }
  return facts;
}

const stateOf = (w: World, id: string): string | undefined => {
  const doc = JSON.parse(readFileSync(w.tracker, "utf8")) as { cards: TrackerCard[] };
  return doc.cards.find((c) => c.id === id)?.state;
};
/**
 * True when the line a session read points at a message of the tick that tells it to go on. The
 * pane gets a pointer ("new message N from tick; run devd inbox"); the text is the stored message.
 */
function namesGoOn(w: World, r: Row, line: Call | undefined): boolean {
  const id = Number(/new message (\d+) from tick/.exec(line?.args ?? "")?.[1]);
  const text = query<{ text: string }>(
    w,
    "SELECT text FROM messages WHERE id = ? AND to_addr = ?",
    id,
    r.name,
  )[0]?.text;
  return text !== undefined && /usage limit of claude is over\. Go on/.test(text);
}

/** The `input` lines of one session logged at or after `from`. */
const inputsOf = (w: World, sid: string, from: number): Call[] =>
  calls(w).filter((c) => c.kind === "input" && c.sid === sid && c.at >= from);

/** The facts of the base run: whether a hold was stored and whether a model call was made during the limit. */
async function baseFacts(
  w: World,
  facts: Facts,
  modelsBefore: number,
  limitAt: number,
): Promise<Facts> {
  // With no hold in the old code, the tick starts the third card during the limit.
  await waitFor(
    () => calls(w).filter((c) => c.kind === "model" && c.at >= limitAt).length >= 1,
    120_000,
  );
  facts.holds = events(w, "provider.held").length;
  facts.modelDuring = calls(w).filter((c) => c.kind === "model" && c.at >= limitAt).length;
  facts.modelsBefore = modelsBefore;
  read(facts.holds === 1, `${w.name}: the store holds one hold for claude (${facts.holds})`);
  read(facts.modelDuring === 0, `${w.name}: no model line during the limit (${facts.modelDuring})`);
  return facts;
}

// ---- run 2 -----------------------------------------------------------------------------------

async function run2(cli: Cli): Promise<void> {
  const w = seedWorld("run2", cli, "claude", { probeMinutes: 1 });
  cleanups.push(() => teardown(w));
  const started = await startRun(w, ["LCH-1", "LCH-2"]);
  if (started === null) {
    read(false, `${w.name}: the timer started two Engineers`);
    return;
  }
  const { sessions } = started;
  const limitAt = now();
  control(w, "claude", "session pane-limit-no-time");
  const shown = await waitFor(
    () => sessions.every((r) => LIMIT_TEXT.test(paneOf(w, r.session_id))),
    30_000,
  );
  read(shown !== null, `${w.name}: both panes show the limit`);
  const held = await waitFor(() => events(w, "provider.held")[0] ?? null, 240_000);
  read(held !== null && held.data.until === null, `${w.name}: the hold has no reset time`);
  const list = devd(w, ["limit"]);
  const probeAt = Date.parse(/next probe (\S+)/.exec(list.stdout)?.[1] ?? "");
  read(
    list.stdout.includes("reset unknown, next probe") && probeAt > limitAt,
    `${w.name}: devd limit shows the next probe (${list.stdout.split("\n")[0]})`,
  );
  const storedAt = held?.at ?? limitAt;
  const released = await waitFor(
    () => events(w, "provider.released").find((e) => e.at >= storedAt) ?? null,
    240_000,
  );
  read(
    released?.data.reason === "probe-ok",
    `${w.name}: the hold is released with ${String(released?.data.reason)}`,
  );
  const releasedAt = released?.at ?? now();
  const probes = calls(w).filter(
    (c) => c.kind === "model" && c.at >= storedAt && c.at <= releasedAt + 2000,
  );
  read(
    probes.length === 1 && probes[0]?.mode === "print",
    `${w.name}: the log gets exactly one probe call (${probes.length})`,
  );
  const between = calls(w).filter(
    (c) => c.kind === "input" && c.at >= storedAt && c.at < releasedAt,
  );
  read(between.length === 0, `${w.name}: no input line during the hold (${between.length})`);
  control(w, "claude", "session ok");
  const nudged = await waitFor(
    () => sessions.every((r) => inputsOf(w, r.session_id, releasedAt - 1000).length >= 1),
    120_000,
  );
  await sleep(20_000);
  for (const r of sessions) {
    const got = inputsOf(w, r.session_id, storedAt);
    read(
      nudged !== null && got.length === 1 && namesGoOn(w, r, got[0]),
      `${w.name}: session ${r.name} reads one line after the probe (${got.length})`,
    );
  }
  const bad = badRows(w);
  read(
    bad.length === 0,
    `${w.name}: no failed launch, resume refusal, blocker or owner need (${bad.join(",")})`,
  );
  const pause = diskPause(w);
  if (pause !== null) {
    say(`${w.name}: the tick paused for the disk: ${pause} bytes free`);
    finish("CANNOT JUDGE");
  }
}

// ---- run 3 -----------------------------------------------------------------------------------

async function run3(cli: Cli): Promise<void> {
  const w = seedWorld("run3", cli, "both", { probeMinutes: 1 });
  cleanups.push(() => teardown(w));
  const started = await startRun(w, ["LCH-1", "LCH-2"], "spawn");
  if (started === null) {
    read(false, `${w.name}: the timer started two Engineers`);
    return;
  }
  const { sessions } = started;
  const limitAt = now();
  control(w, "claude", `session pane-limit ${RESET_MINUTES}`);
  const shown = await waitFor(
    () => sessions.every((r) => LIMIT_TEXT.test(paneOf(w, r.session_id))),
    30_000,
  );
  read(shown !== null, `${w.name}: both claude panes show the limit`);
  const reset = resetOfPane(paneOf(w, sessions[0]?.session_id ?? ""), limitAt);
  const held = await waitFor(() => events(w, "provider.held")[0] ?? null, 240_000);
  const until = Number(held?.data.until);
  read(held !== null && until === reset, `${w.name}: the store holds claude until ${iso(until)}`);
  const storedAt = held?.at ?? limitAt;
  const holdEnd = until + 60_000;
  // The script ends the process of the first session.
  const [ended, other] = sessions;
  if (ended === undefined || other === undefined) throw new StepError("run 3 has no two sessions");
  const pid = tmuxIn(w, [
    "-L",
    `devd-${ended.session_id}`,
    "list-panes",
    "-t",
    `devd-${ended.session_id}`,
    "-F",
    "#{pane_pid}",
  ]).stdout;
  say(`${w.name}: ends the process ${pid} of ${ended.name}`);
  sh("kill", ["-TERM", pid]);
  const gone = await waitFor(
    () =>
      tmuxIn(w, ["-L", `devd-${ended.session_id}`, "has-session", "-t", `devd-${ended.session_id}`])
        .status !== 0,
    30_000,
  );
  read(gone !== null, `${w.name}: the session ${ended.name} has ended`);
  // The third card: on a machine list the tick starts no Engineer of `hq`, so one real spawn on
  // the machine starts it while claude is held, with no model choice and no override. It must go
  // to codex and run.
  writeTracker(w, [
    { id: "LCH-1", state: "In Progress" },
    { id: "LCH-2", state: "In Progress" },
    { id: "LCH-3", state: "Todo" },
  ]);
  const spawned = await spawnAll(w, ["LCH-3"]);
  read(spawned, `${w.name}: the spawn of the third card on hq while claude is held exits 0`);
  const third = await waitFor(
    () => running(w).find((r) => r.card_id === "file-c_LCH-3") ?? null,
    60_000,
  );
  read(third !== null, `${w.name}: the third card has a running Engineer during the hold`);
  const codexModels = () =>
    calls(w).filter((c) => c.tool === "codex" && c.kind === "model" && c.at < holdEnd);
  read(
    codexModels().length === 1,
    `${w.name}: the log has exactly one codex model line during the hold (${codexModels().length})`,
  );
  while (now() < holdEnd + 1000) await sleep(1000);
  const claudeDuring = calls(w).filter(
    (c) =>
      c.tool === "claude" &&
      c.at >= storedAt &&
      c.at < holdEnd &&
      (c.kind === "model" || c.kind === "input"),
  );
  read(
    claudeDuring.length === 0,
    `${w.name}: the ended session is not resumed and no claude line is logged during the hold (${claudeDuring.length})`,
  );
  control(w, "claude", "session ok");
  const resumed = await waitFor(
    () =>
      calls(w).find((c) => c.tool === "claude" && c.kind === "model" && c.at >= holdEnd) ?? null,
    150_000,
  );
  read(
    resumed?.args.includes("--resume") === true && resumed.args.includes(ended.session_id),
    `${w.name}: the first claude model line after the hold is the --resume of ${ended.name}`,
  );
  const nudged = await waitFor(() => inputsOf(w, other.session_id, holdEnd).length >= 1, 120_000);
  await sleep(20_000);
  const got = inputsOf(w, other.session_id, holdEnd);
  read(
    nudged !== null && got.length === 1 && namesGoOn(w, other, got[0]),
    `${w.name}: the other session reads one line to go on (${got.length})`,
  );
  const bad = badRows(w);
  read(
    bad.length === 0,
    `${w.name}: no failed launch, resume refusal, blocker or owner need (${bad.join(",")})`,
  );
  const pause = diskPause(w);
  if (pause !== null) {
    say(`${w.name}: the tick paused for the disk: ${pause} bytes free`);
    finish("CANNOT JUDGE");
  }
}

// ---- main ------------------------------------------------------------------------------------

/** The CLI under test: the installed one, the one of a base revision, or the build of this tree. */
function chooseCli(): Cli {
  if (installed) {
    const devdPath = Bun.which("devd") ?? "";
    const h = installedHolds(here);
    say(`installed devd: ${devdPath}`);
    say(`installed version ${h.version}; landed commit ${h.commit.slice(0, 12)}; held: ${h.held}`);
    if (h.held !== "held") return finish("CANNOT JUDGE");
    say(`the release tag v${h.version} holds the landed commit`);
    return { devd: devdPath, tree: here };
  }
  if (baseRev !== undefined) {
    say(`base revision ${baseRev}`);
    return build(join(out, "base-cli"), baseRev);
  }
  return build(join(out, "cli"));
}

/** Run 1 again with the CLI of the old release, in its own process: it must fail as the facts say. */
function baseRun(): void {
  const dir = join(out, "base");
  const r = spawnSync(
    process.execPath,
    [import.meta.path, "--out", dir, "--base-only", baseChoice],
    { encoding: "utf8", cwd: here, timeout: 900_000 },
  );
  const last = r.stdout.trim().split("\n").at(-1) ?? "";
  const file = join(dir, "facts.json");
  const facts = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Facts) : {};
  say(
    `the base run (${baseChoice}): exit ${r.status}, last line "${last}", facts ${JSON.stringify(facts)}`,
  );
  read(
    r.status === 1 &&
      last === "RESULT: FAIL" &&
      facts.started === 2 &&
      facts.limited === 2 &&
      facts.holds === 0 &&
      Number(facts.modelDuring) >= 1,
    "the base run starts both sessions, shows the limit, stores no hold, calls a model during the limit and ends with RESULT: FAIL",
  );
}

/** One run on its own: its timers and sessions stop before the next run starts. */
async function alone(run: () => Promise<unknown>): Promise<void> {
  const before = worlds.length;
  try {
    await run();
  } finally {
    for (const w of worlds.splice(before)) teardown(w);
  }
}

async function main(): Promise<void> {
  const cli = chooseCli();
  if (baseRev !== undefined) {
    writeFileSync(join(out, "facts.json"), JSON.stringify(await run1(cli, true)));
    // The old code shows the limit with two sessions and calls a model during it: its run fails.
    return finish("FAIL");
  }
  if (only === undefined || only === "1") await alone(() => run1(cli, false));
  if (only === undefined || only === "2") await alone(() => run2(cli));
  if (only === undefined || only === "3") await alone(() => run3(cli));
  if (!installed && only === undefined) baseRun();
}

try {
  await main();
} catch (e) {
  say(`FAILED a step could not run: ${e instanceof Error ? e.message : String(e)}`);
  failures++;
}
finish(failures === 0 ? "PASS" : "FAIL");
