import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import {
  type ExitReason,
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  type NewSession,
  Store,
} from "../../../src/core/store.ts";
import { doneCard, runHandoff } from "../../../src/sessions/done.ts";
import { refreshSessions, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The secret the stored hash of each test session is of; the detached call carries it. */
const SECRET = "d4".repeat(32);
const ID = "00000000-0000-4000-8000-000000000001";
const CARD = LinearId.parse("A-1");
const INSIDE = {
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: ID,
  DEVD_ROLE: "engineer",
  DEVD_CARD: "A-1",
};

function setup() {
  const dir = tempDir("devd-blocked-exit-");
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  const worktree = join(dir, "wt");
  mkdirSync(worktree, { recursive: true });
  const deps = {
    store,
    runner,
    clock: new FakeClock(5_000),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    git: NO_GIT,
  };
  const spawn = (over: Partial<NewSession> = {}) => {
    insertOpen(store, {
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd: worktree,
      status: "running",
      started_at: 1_000,
      ...over,
    });
    store.setSessionSecretHash(over.session_id ?? ID, hashSessionSecret(SECRET));
    runner.status_.set(ID, "running");
  };
  const exits = () =>
    store.listEvents().filter((e) => e.kind === "session.exit" && e.data.session === ID);
  const row = () => store.getSession(ID);
  return { dir, store, runner, deps, spawn, exits, row };
}

/** Runs the detached call a block or done from inside the session queued. */
async function runDetached(t: ReturnType<typeof setup>) {
  const id = t.runner.detached.at(-1)?.[1] ?? "";
  const res = await runHandoff({ handoffId: id, env: { DEVD_SESSION_SECRET: SECRET } }, t.deps);
  if (!res.ok) throw new Error(JSON.stringify(res.error));
}

describe("devd done --blocked records the exit reason blocked", () => {
  test("from outside the session", async () => {
    const t = setup();
    t.spawn();
    const res = await doneCard({ card: CARD, blocked: "need the spec", env: {} }, t.deps);
    expect(res.ok).toBe(true);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(t.exits().map((e) => e.data.reason)).toEqual(["blocked"]);
    expect(t.store.blockedReason(ID)).toBe("need the spec");
  });

  test("from inside the session, through the hand-off", async () => {
    const t = setup();
    t.spawn();
    const res = await doneCard({ card: CARD, blocked: "need the spec", env: INSIDE }, t.deps);
    expect(res.ok && res.value.kind).toBe("handed-off");
    expect(t.row()?.status).toBe("running");
    await runDetached(t);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(t.exits().map((e) => e.data.reason)).toEqual(["blocked"]);
  });

  test("the success form still records done", async () => {
    const t = setup();
    t.spawn();
    t.store.upsertCard({
      card_id: CardId.parse("A-1"),
      repo: "r",
      card_class: null,
      spawn_time: 1_000,
      merge_time: 2_000,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    const res = await doneCard({ card: CARD, blocked: null, env: {} }, t.deps);
    expect(res.ok).toBe(true);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(t.exits().map((e) => e.data.reason)).toEqual(["done"]);
  });
});

describe("the process ended after card.blocked was appended", () => {
  test("the detached call finds it ended and records blocked, not null", async () => {
    const t = setup();
    t.spawn();
    await doneCard({ card: CARD, blocked: "need the spec", env: INSIDE }, t.deps);
    t.runner.status_.set(ID, "stopped");
    await runDetached(t);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(t.exits().map((e) => e.data.reason)).toEqual(["blocked"]);
    expect(t.runner.stops).toEqual([]);
  });

  test("the poll finds it ended first and records blocked; the detached call adds no exit", async () => {
    const t = setup();
    t.spawn();
    await doneCard({ card: CARD, blocked: "need the spec", env: INSIDE }, t.deps);
    t.runner.status_.set(ID, "stopped");
    const polled = await refreshSessions(t.deps);
    expect(polled.ok).toBe(true);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(t.runner.resumes).toEqual([]);
    await runDetached(t);
    expect(t.exits().map((e) => e.data.reason)).toEqual(["blocked"]);
  });

  test("a session that ended with no outcome event still records null", async () => {
    const t = setup();
    t.spawn();
    t.runner.status_.set(ID, "stopped");
    await refreshSessions({ ...t.deps }, {});
    expect(t.exits().map((e) => e.data.reason)).toEqual([null]);
    expect(t.row()?.exit_reason).toBeNull();
  });

  test("a block of an earlier attempt does not count after a resume", async () => {
    const t = setup();
    t.spawn();
    await doneCard({ card: CARD, blocked: "need the spec", env: {} }, t.deps);
    expect(t.store.markSessionResumed(ID)).toBe(true);
    expect(t.store.recordSessionExit(ID, null)).toBe(true);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: null });
  });

  test("a card.done as the latest outcome records null", () => {
    const t = setup();
    t.spawn();
    t.store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "x" });
    t.store.appendEvent("card.done", { card: "A-1", session: ID });
    t.store.recordSessionExit(ID, null);
    expect(t.row()?.exit_reason).toBeNull();
  });
});

describe("the poll and a gone blocked session", () => {
  async function blocked() {
    const t = setup();
    t.spawn();
    await doneCard({ card: CARD, blocked: "need the spec", env: {} }, t.deps);
    return t;
  }

  test("is not resumed as a crash", async () => {
    const t = await blocked();
    for (let i = 0; i < 2; i++) await refreshSessions(t.deps);
    expect(t.runner.resumes).toEqual([]);
    expect(t.store.listEvents().filter((e) => e.kind === "session.crash-told")).toEqual([]);
    expect(t.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
  });

  test("is held from a pending message; an explicit resume clears the reason", async () => {
    const t = await blocked();
    const id = t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p1",
      to: "eng:A-1",
      text: "use the v2 spec",
    });
    await refreshSessions(t.deps);
    expect(t.runner.resumes).toEqual([]);
    const cli = depsFor(
      { home: t.dir, clock: t.deps.clock },
      () => {},
      () => {},
    );
    await tickPass({ ...cli, runner: () => t.runner }, {}, t.deps, main);
    expect(t.runner.resumes).toEqual([]);
    expect(t.store.autoResumesOf(ID, "message")).toBe(0);
    expect(t.store.pendingMessages(["eng:A-1", ID]).map((m) => m.id)).toEqual([id]);
    const res = await resumeSession({ session: "eng:A-1", message: "continue", env: {} }, t.deps);
    expect(res.ok).toBe(true);
    expect(t.runner.resumes).toEqual([ID]);
    expect(t.row()).toMatchObject({ status: "running", exit_reason: null });
  });

  test("a TL gone with no reason and no outcome is still resumed as a crash", async () => {
    const t = setup();
    t.spawn({ name: "tl:p1", role: "tl", card_id: null });
    t.runner.status_.set(ID, "stopped");
    await refreshSessions(t.deps);
    expect(t.runner.resumes).toEqual([]);
    const cli = depsFor(
      { home: t.dir, clock: t.deps.clock },
      () => {},
      () => {},
    );
    await tickPass({ ...cli, runner: () => t.runner }, {}, t.deps, main);
    expect(t.runner.resumes).toEqual([ID]);
    expect(t.store.crashResumes(ID)).toBe(1);
  });
});

describe("migration 25", () => {
  const OLD: readonly ExitReason[] = ["done", "stop", "wall-time"];

  test("a version 24 database keeps its rows and then accepts blocked", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path);
    for (const m of MIGRATIONS.filter((m) => m.version <= 24)) db.run(m.sql);
    db.run("PRAGMA user_version = 24");
    OLD.forEach((reason, i) => {
      db.run(
        `INSERT INTO sessions (session_id, name, role, card_id, machine, runtime, handle, cwd,
           status, started_at, exit_reason, auto_resumes, blocks_in_row, idle_since, input_tokens)
         VALUES ('s${i}', 'eng:A-${i}', 'engineer', 'A-${i}', 'hq', 'fake', 'h', '/w', 'gone',
           ${100 + i}, '${reason}', ${i}, ${i + 1}, ${i + 7}, ${i * 10})`,
      );
    });
    db.run(
      `INSERT INTO sessions (session_id, name, role, machine, runtime, handle, cwd, status, started_at)
       VALUES ('live', 'em', 'em', 'hq', 'fake', 'h', '/w', 'running', 500)`,
    );
    db.close();

    const opened = Store.open(path, new FakeClock(9_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    expect(store.schemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    const rows = store.listSessions();
    expect(rows.map((r) => [r.session_id, r.exit_reason])).toEqual([
      ["s0", "done"],
      ["s1", "stop"],
      ["s2", "wall-time"],
      ["live", null],
    ]);
    expect(rows[2]).toMatchObject({
      auto_resumes: 2,
      blocks_in_row: 3,
      idle_since: 9,
      input_tokens: 20,
      card_id: "A-2",
    });
    expect(store.recordSessionExit("live", "blocked")).toBe(true);
    expect(store.getSession("live")?.exit_reason).toBe("blocked");
    store.close();

    const raw = new Database(path);
    const insert = (id: string, name: string, reason: string) =>
      raw.run(
        `INSERT INTO sessions (session_id, name, role, machine, runtime, handle, cwd, status,
           started_at, exit_reason)
         VALUES ('${id}', '${name}', 'em', 'hq', 'fake', 'h', '/w', 'gone', 1, '${reason}')`,
      );
    expect(() => insert("x1", "n1", "blocked")).not.toThrow();
    expect(() => insert("x2", "n2", "crashed")).toThrow(/CHECK/);
    raw.close();
  });
});
