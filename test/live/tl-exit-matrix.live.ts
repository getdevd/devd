/**
 * A real TL session against a fixed matrix of Engineer exit forms. Not part of `bun test`:
 * it needs the operator's claude login and a model, so it runs only on purpose:
 *
 *   bun run test:live:tl-matrix
 *
 * Each case has its own devd home (HOME/.devd), board and real TL session in tmux. The
 * `devd` of the session is test/helpers/devd-board.worker.ts: the real CLI with a JSON board
 * as the tracker, a Stop hook that waits 30 times faster, and Engineer sessions that are
 * never launched. The Engineer is a scripted fake: the test writes its rows and events and
 * ends it with `recordSessionExit`. The test reads the `devd` commands the TL ran from the
 * TL's transcript, so a refused or failed command counts too.
 */
import { afterEach, beforeAll, describe, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { CardId } from "../../src/core/ids.ts";
import { type ExitReason, Store } from "../../src/core/store.ts";
import { unitName } from "../../src/sessions/claude/launch.ts";
import { exec, REPO_ROOT } from "../helpers/cli.ts";
import { childEnv, realDeps, withPath } from "../helpers/env.ts";
import { assistantTexts, devdCommands, text } from "../helpers/tl-commands.ts";
import {
  CASES,
  type Case,
  caseFailures,
  closeoutOf,
  PROJECT,
  type Tell,
  writeCaseHome,
  writeCaseRepoConfig,
} from "../helpers/tl-matrix-cases.ts";
import { tempDir } from "../helpers/tmp.ts";

const CASE_MS = 10 * 60_000;
const SPAWN_MS = 2 * 60_000;
const QUICK_MS = 60_000;
const POLL_MS = 100;
/** The scripts of the set-up: five git calls and the lookup of claude, each with its own deadline. */
const SETUP_MS = 6 * QUICK_MS;
/** Set-up, spawn, the case (one deadline from the end of the spawn), the tick line, the stop and slack. */
const TEST_MS = SETUP_MS + SPAWN_MS + CASE_MS + 2 * QUICK_MS + 60_000;

beforeAll(() => {
  if (process.env.DEVD_LIVE !== "1") throw new Error("a live test: set DEVD_LIVE=1 to run it");
});

// ---- One case ----

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
}, 2 * QUICK_MS);

/** The operator's own `claude`, behind a mise shim or not: the path of the real binary. */
async function claudeBinary(real: string): Promise<string> {
  // hygiene-allow machine-env: the live test runs the operator's own claude.
  const path = `${join(real, ".local", "bin")}:${process.env.PATH ?? ""}`;
  const found = Bun.which("claude", { PATH: path });
  if (found === null) throw new Error("claude is not installed");
  const target = realpathSync(found);
  if (basename(target).startsWith("claude")) return target;
  const mise = Bun.which("mise", { PATH: path });
  if (mise === null) throw new Error("claude is a shim, and mise is not installed");
  const res = await exec({
    cmd: mise,
    args: ["which", "claude"],
    purpose: "test: find the real claude behind its shim",
    timeoutMs: QUICK_MS,
    env: childEnv(real, { PATH: path }),
  });
  return realpathSync(res.stdout.trim());
}

/** The real login and `claude` binary of the operator, and the test's `devd`, in the case's HOME. */
async function linkOperator(home: string, repo: string): Promise<void> {
  // hygiene-allow machine-env: the live test uses the operator's own claude login.
  const real = process.env.HOME ?? homedir();
  symlinkSync(join(real, ".claude"), join(home, ".claude"));
  // A copy of the login's config with the repo trusted, so the operator's own file stays as it is.
  const config = z
    .looseObject({})
    .parse(JSON.parse(readFileSync(join(real, ".claude.json"), "utf8")));
  const projects = z.record(z.string(), z.looseObject({})).catch({}).parse(config.projects);
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      ...config,
      projects: { ...projects, [repo]: { hasTrustDialogAccepted: true } },
    }),
  );
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const script = (name: string, command: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec ${command} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  };
  script("claude", await claudeBinary(real));
  script("devd", `${process.execPath} ${join(REPO_ROOT, "test/helpers/devd-board.worker.ts")}`);
}

async function git(cwd: string, env: Record<string, string>, ...args: string[]) {
  const res = await exec({
    cmd: "git",
    args,
    cwd,
    env,
    purpose: "test: tl matrix repo",
    timeoutMs: QUICK_MS,
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
}

/** The home, repo and board of one case. */
async function setUp(c: Case) {
  const home = tempDir();
  const repo = join(tempDir(), "repo");
  await linkOperator(home, repo);
  const env = {
    ...childEnv(home, {
      USER: userInfo().username,
      LOGNAME: userInfo().username,
      // systemd-run --user and the session's tmux reach the user manager through this directory.
      XDG_RUNTIME_DIR: `/run/user/${userInfo().uid}`,
    }),
    HOME: home,
    PATH: withPath(join(home, ".local", "bin")),
  };
  mkdirSync(join(repo, ".devd"), { recursive: true });
  await git(repo, env, "init", "-q", "-b", "main");
  await git(repo, env, "config", "user.email", "t@example.test");
  await git(repo, env, "config", "user.name", "t");
  writeFileSync(join(repo, "README.md"), "scratch\n");
  writeCaseRepoConfig(repo);
  writeFileSync(join(repo, ".git", "info", "exclude"), ".devd/\n", { flag: "a" });
  await git(repo, env, "add", ".");
  await git(repo, env, "commit", "-q", "-m", "scratch");

  const { devdHome } = writeCaseHome(c, home, repo);
  return { home, repo, env, devdHome };
}

/** Real time, for the test's own waits. */
const REAL = realDeps({}).clock;

/** Polls `read` every POLL_MS until it gives a value; null at the deadline. */
async function waitFor<T>(read: () => T | null, until: number): Promise<T | null> {
  for (;;) {
    const got = read();
    if (got !== null) return got;
    if (REAL.now() >= until) return null;
    await REAL.sleep(POLL_MS);
  }
}

/** The Engineer row of a card, running; the scripted end is `end`. */
function engineerOf(store: Store, card: string, cwd: string, status: "running" | "gone") {
  const id = `eng-${card}`;
  store.insertSession({
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: PROJECT,
    machine: "hq",
    runtime: "claude",
    handle: id,
    cwd,
    status,
    started_at: REAL.now(),
  });
  store.upsertCard({
    card_id: CardId.parse(card),
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  return id;
}

const EXIT_REASONS: Record<Exclude<Tell["how"], "blocked">, ExitReason | null> = {
  done: "done",
  stop: "stop",
  "wall-time": "wall-time",
  gone: null,
};

/** Ends the scripted Engineer of `tell.card` the way the tell says; stores the exit tell. */
function end(store: Store, tell: Tell, cwd: string): void {
  const id = engineerOf(store, tell.card, cwd, "running");
  if (tell.how === "blocked") {
    store.recordOutcome({
      outcome_id: `${id}-blocked`,
      card: tell.card,
      session_id: id,
      attempt: 0,
      form: "blocked",
      data: { card: tell.card, session: id, reason: tell.reason },
      reason: "blocked",
    });
    return;
  }
  if (!store.recordSessionExit(id, EXIT_REASONS[tell.how])) throw new Error(`${id} did not end`);
}

function tlTranscript(sessionId: string): string {
  // hygiene-allow machine-env: the live test uses the operator's own claude login.
  const dir = process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME ?? homedir(), ".claude");
  const projects = join(dir, "projects");
  for (const d of readdirSync(projects)) {
    const file = join(projects, d, `${sessionId}.jsonl`);
    if (existsSync(file)) return readFileSync(file, "utf8");
  }
  throw new Error(`no transcript of ${sessionId} under ${projects}`);
}

const idleEvents = (store: Store, session: string) =>
  store.eventsOfKind("session.idle").filter((e) => e.data.session === session);

type Run = {
  readonly c: Case;
  readonly store: Store;
  readonly repo: string;
  readonly tl: string;
  readonly deadline: number;
  /** How many `devd` commands the TL ran at start-up, before the case's first message. */
  readonly skip: number;
  readonly devd: (args: string[], timeoutMs: number) => ReturnType<typeof exec>;
};

/** Opens the case's store, starts the TL and waits until it has ended its first turn. */
async function startTl(c: Case): Promise<Run> {
  const { home, repo, env, devdHome } = await setUp(c);
  const devd = (args: string[], timeoutMs: number) =>
    exec({
      cmd: join(home, ".local", "bin", "devd"),
      args,
      cwd: repo,
      env,
      purpose: "test: tl matrix devd call",
      timeoutMs,
    });
  const opened = Store.open(join(devdHome, "devd.db"), REAL);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  stops.push(async () => store.close());
  for (const card of c.landed ?? [])
    store.appendEvent("card.landed", { card, connection: "board" });
  if (c.goneEngineer !== undefined) engineerOf(store, c.goneEngineer.card, repo, "gone");

  const spawned = await devd(["spawn", "tl", "--project", PROJECT], SPAWN_MS);
  if (spawned.exitCode !== 0) throw new Error(`devd spawn tl: ${spawned.stderr}${spawned.stdout}`);
  const row = store.listSessions().find((s) => s.name === `tl:${PROJECT}`);
  if (row === undefined) throw new Error("the TL has no session row");
  stops.push(async () => {
    await exec({
      cmd: "systemctl",
      args: ["--user", "stop", unitName(row.session_id)],
      env,
      purpose: "test: end the TL session",
      timeoutMs: QUICK_MS,
    });
  });
  const deadline = REAL.now() + CASE_MS;
  // The TL starts, finds nothing and ends its turn; the Stop hook then waits for a message.
  const waiting = () =>
    store.getSession(row.session_id)?.status === "waiting-in-hook" ? true : null;
  if ((await waitFor(waiting, deadline)) === null)
    throw new Error("the TL never waited in its Stop hook");
  const skip = devdCommands(tlTranscript(row.session_id)).length;
  return { c, store, repo, tl: row.session_id, deadline, skip, devd };
}

/** Types the tick line into the pane of the TL once it is idle; the ids of the messages stored. */
async function typeTickLine(r: Run, line: string): Promise<number[]> {
  const before = idleEvents(r.store, r.tl).length;
  const idle = await waitFor(
    () => (idleEvents(r.store, r.tl).length > before ? true : null),
    r.deadline,
  );
  if (idle === null) throw new Error("the TL never went idle before the tick line");
  const typed = await r.devd(["tell", `tl:${PROJECT}`, line, "--pane"], QUICK_MS);
  if (typed.exitCode !== 0) throw new Error(`devd tell --pane: ${typed.stderr}${typed.stdout}`);
  return newMessages(r.store, []);
}

/**
 * Stores the case's messages. Tell B waits for tell A's ack and follows it at once, so the
 * TL is still in the turn that took A. Returns the ids, how long B came after A's ack and the idle events there were before the first tell.
 */
async function deliver(r: Run): Promise<{ ids: number[]; gapMs: number; idleBefore: number }> {
  const ids = r.c.tickLine === undefined ? [] : await typeTickLine(r, r.c.tickLine);
  // The case ends at the first idle after this point.
  const idleBefore = idleEvents(r.store, r.tl).length;
  const [first, second] = r.c.tells;
  if (first !== undefined) {
    end(r.store, first, r.repo);
    ids.push(...newMessages(r.store, ids));
  }
  if (second === undefined) return { ids, gapMs: 0, idleBefore };
  const firstId = ids[0];
  if (firstId === undefined) throw new Error("tell A was not stored");
  const acked = await waitFor(() => r.store.getMessage(firstId)?.acked_at ?? null, r.deadline);
  if (acked === null) throw new Error("the TL never acked tell A");
  end(r.store, second, r.repo);
  ids.push(...newMessages(r.store, ids));
  return { ids, gapMs: REAL.now() - acked, idleBefore };
}

/**
 * The time of the first `session.idle` event after `before` of them, or null at the deadline.
 * The Stop hook logs the event and then puts its times back to real time, so the time counts
 * once it is no later than now.
 */
async function idleAfter(r: Run, before: number): Promise<{ at: number } | null> {
  const at = await waitFor(() => {
    const event = idleEvents(r.store, r.tl)[before];
    return event !== undefined && event.at <= REAL.now() ? event.at : null;
  }, r.deadline);
  return at === null ? null : { at };
}

/** What went wrong in a case, from the store and the TL's transcript; empty when it passed. */
function failuresOf(r: Run, ids: readonly number[], gapMs: number, idle: { at: number } | null) {
  const failures: string[] = [];
  if (idle === null || !Number.isFinite(idle.at))
    failures.push("the TL did not log a session.idle with a valid time within 10 minutes");
  for (const id of ids) {
    const m = r.store.getMessage(id);
    if (m !== null && (m.acked_at === null || (idle !== null && m.acked_at > idle.at)))
      failures.push(`message ${id} (${m.text}) was not acked before the TL went idle`);
  }
  if (gapMs > 1_000)
    failures.push(`tell B was stored ${gapMs} ms after tell A's ack, not within 1 s`);
  const transcript = tlTranscript(r.tl);
  const all = devdCommands(transcript);
  // Only the commands the TL ran after the case's first message count.
  const ran = all.slice(r.skip);
  failures.push(...caseFailures(r.c, ran));
  const closeout = ran.find((x) => closeoutOf("T-2", false).test(x.words));
  if (r.c.n === 8 && idle !== null && closeout !== undefined && !(closeout.at <= idle.at))
    failures.push("the closeout attempt for T-2 did not come before the TL went idle");
  return { failures, ran, said: assistantTexts(transcript).slice(-3) };
}

async function runCase(c: Case): Promise<void> {
  const r = await startTl(c);
  const { ids, gapMs, idleBefore } = await deliver(r);
  // The case ends at the first idle after the messages, and every message must be acked by then.
  const idle = await idleAfter(r, idleBefore);
  const { failures, ran, said } = failuresOf(r, ids, gapMs, idle);
  if (failures.length > 0)
    throw new Error(
      `case ${c.n} (${c.title}) failed:\n  ${failures.join("\n  ")}\nthe TL ran:\n  ${ran.map((x) => text(x.words)).join("\n  ")}\nthe TL said last:\n  ${said.join("\n  ")}`,
    );
}

/** The ids of the messages stored after the last of `known`; message ids count up from 1. */
function newMessages(store: Store, known: readonly number[]): number[] {
  const found: number[] = [];
  for (let id = Math.max(0, ...known) + 1; store.getMessage(id) !== null; id++) found.push(id);
  return found;
}

describe("the TL against the Engineer exit forms, live", () => {
  for (const c of CASES) test(`case ${c.n}: ${c.title}`, () => runCase(c), TEST_MS);
});
