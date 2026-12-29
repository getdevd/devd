import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_000_000;
const TEXT = "the build is green";
const MAX_BLOCKS = 8;
type Role = "em" | "tl" | "engineer";

const NAMES: Record<Role, string> = { em: "em", tl: "tl:P", engineer: "eng:A-1" };
const sid = (n: number) => `${n}${n}${n}${n}${n}${n}${n}${n}-1111-4111-8111-111111111111`;

function newHome() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  return { home, path: join(home, ".devd", "devd.db") };
}

function row(id: string, role: Role): NewSession {
  return {
    session_id: id,
    name: NAMES[role],
    role,
    card_id: role === "engineer" ? "A-1" : null,
    project: role === "em" ? null : "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: 1,
  };
}

function depsFor(home: string, clock: FakeClock, id: string, role: Role) {
  const o = { out: "", err: "" };
  const deps: CliDeps = {
    clock,
    env: {
      HOME: home,
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: id,
      DEVD_ROLE: role,
      ...(role === "engineer" ? { DEVD_CARD: "A-1" } : { DEVD_PROJECT: "P" }),
    },
    cwd: "/nonexistent",
    out: (t) => {
      o.out += t;
    },
    err: (t) => {
      o.err += t;
    },
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => JSON.stringify({ stop_hook_active: true }),
  };
  return { deps, o };
}

/** A store with one session of the role, holding `blocks`, and a pending message when `pending`. */
function seeded(role: Role, blocks: number, pending: boolean) {
  const { home, path } = newHome();
  const clock = new FakeClock(START);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const id = sid(5);
  opened.value.insertSession(row(id, role));
  opened.value.setBlocksInRow(id, blocks);
  if (pending)
    opened.value.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: NAMES[role],
      text: TEXT,
    });
  opened.value.close();
  return { home, path, clock, id };
}

function stored(path: string, id: string) {
  const s = Store.open(path, new FakeClock(0));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return {
      session: s.value.getSession(id),
      pending: s.value.pendingMessages([NAMES.em, NAMES.tl, NAMES.engineer]).length,
    };
  } finally {
    s.value.close();
  }
}

describe.each<Role>(["em", "tl"])("the Stop hook of the %s does not hold", (role) => {
  test("with no message it returns at once and marks the session idle", async () => {
    const { home, path, clock, id } = seeded(role, 0, false);
    const { deps, o } = depsFor(home, clock, id, role);
    const spy = spyOn(Store.prototype, "setSessionLive");
    try {
      expect(await main(["hook", "Stop"], deps)).toBe(0);
      expect(spy.mock.calls.some((c) => c[1] === "waiting-in-hook")).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(o.out).toBe("");
    expect(clock.now()).toBe(START);
    expect(clock.pendingTimers()).toBe(0);
    const after = stored(path, id).session;
    expect(after?.status).toBe("running");
    expect(after?.idle_since).toBe(START);
  });

  test("with a message it reports idle without delivering or acknowledging it", async () => {
    const { home, path, clock, id } = seeded(role, 0, true);
    const { deps, o } = depsFor(home, clock, id, role);
    const spy = spyOn(Store.prototype, "setSessionLive");
    try {
      expect(await main(["hook", "Stop"], deps)).toBe(0);
      expect(spy.mock.calls.some((c) => c[1] === "waiting-in-hook")).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(o.out).toBe("");
    expect(clock.now()).toBe(START);
    const after = stored(path, id);
    expect(after.session?.blocks_in_row).toBe(0);
    expect(after.session?.idle_since).toBe(START);
    expect(after.session?.status).toBe("running");
    expect(after.pending).toBe(1);
  });

  test("with a message inside the batch window it returns at once and leaves it pending", async () => {
    const { home, path, clock, id } = seeded(role, 0, false);
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.addMessage({
      kind: "session-tell",
      type: "message",
      from: "poll",
      to: NAMES[role],
      text: TEXT,
    });
    opened.value.close();
    const { deps, o } = depsFor(home, clock, id, role);
    const spy = spyOn(Store.prototype, "setSessionLive");
    try {
      expect(await main(["hook", "Stop"], deps)).toBe(0);
      expect(spy.mock.calls.some((c) => c[1] === "waiting-in-hook")).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(o.out).toBe("");
    expect(clock.now()).toBe(START);
    const after = stored(path, id);
    expect(after.pending).toBe(1);
    expect(after.session?.status).toBe("running");
    expect(after.session?.idle_since).toBe(START);
  });

  test("at the most blocks the message stays pending and the session goes idle", async () => {
    const cases = [MAX_BLOCKS - 1, MAX_BLOCKS, MAX_BLOCKS + 1];
    for (const seed of cases) {
      const { home, path, clock, id } = seeded(role, seed, true);
      const { deps, o } = depsFor(home, clock, id, role);
      const spy = spyOn(Store.prototype, "setSessionLive");
      try {
        expect(await main(["hook", "Stop"], deps)).toBe(0);
        expect(spy.mock.calls.some((c) => c[1] === "waiting-in-hook")).toBe(false);
      } finally {
        spy.mockRestore();
      }
      expect(o.out).toBe("");
      expect(clock.now()).toBe(START);
      const after = stored(path, id);
      expect(after.pending).toBe(1);
      expect(after.session?.status).toBe("running");
      expect(after.session?.blocks_in_row).toBe(seed);
      expect(after.session?.idle_since).toBe(START);
    }
  });
});

describe("the Stop hook of an Engineer reports idle", () => {
  test("with no message it returns without waiting", async () => {
    const { home, path, clock, id } = seeded("engineer", 0, false);
    // This case tests the wait, not the nudge: an outcome in the attempt ends the nudge.
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.appendEvent("card.done", { session: id, card: "A-1" });
    opened.value.close();
    const { deps } = depsFor(home, clock, id, "engineer");
    const spy = spyOn(Store.prototype, "setSessionLive");
    try {
      await main(["hook", "Stop"], deps);
      expect(spy.mock.calls.some((c) => c[1] === "waiting-in-hook")).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(clock.now()).toBe(START);
    expect(stored(path, id).session?.idle_since).toBe(START);
  });
});

describe("the migration of waiting-in-hook rows", () => {
  test("EM and TL rows become running; an Engineer row stays; a message remains pending", async () => {
    const { home, path } = newHome();
    const T = 777_000;
    const db = new Database(path, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version < 49)) db.run(m.sql);
    db.run("PRAGMA user_version = 48");
    db.close();
    const prev = new Database(path, { strict: true });
    const put = (id: string, role: Role, idle: number | null) => {
      const r = row(id, role);
      prev
        .query(
          `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle,
          cwd, status, started_at, idle_since)
         VALUES ($session_id, $name, $role, $card_id, $project, 'hq', 'claude', 'h', '/w',
          'waiting-in-hook', 1, $idle)`,
        )
        .run({
          session_id: r.session_id,
          name: id === sid(1) ? r.name : `${r.name}${id.slice(0, 2)}`,
          role: r.role,
          card_id: r.card_id,
          project: r.project,
          idle,
        });
    };
    put(sid(1), "em", null);
    put(sid(2), "tl", null);
    put(sid(3), "engineer", null);
    put(sid(4), "em", T);
    put(sid(6), "tl", T);
    prev.run(
      "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('message', 'owner', 'em', ?, 1)",
      [TEXT],
    );
    prev.close();

    const clock = new FakeClock(START);
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const s = opened.value;
    const get = (n: number) => s.getSession(sid(n));
    expect([get(1)?.status, get(2)?.status]).toEqual(["running", "running"]);
    expect([get(1)?.idle_since, get(2)?.idle_since]).toEqual([START, START]);
    expect([get(4)?.status, get(6)?.status]).toEqual(["running", "running"]);
    expect([get(4)?.idle_since, get(6)?.idle_since]).toEqual([T, T]);
    expect(get(3)?.status).toBe("waiting-in-hook");
    expect(s.pendingMessages([NAMES.em])).toHaveLength(1);
    s.close();
    // The rows were written before the secret column; the Stop call needs the secret's hash.
    const after = new Database(path, { strict: true });
    after.run("UPDATE sessions SET secret_hash = ?", [hashSessionSecret("test-secret")]);
    after.close();

    const { deps, o } = depsFor(home, clock, sid(1), "em");
    expect(await main(["hook", "Stop"], deps)).toBe(0);
    expect(o.out).toBe("");
    expect(stored(path, sid(1)).pending).toBe(1);
    expect(clock.now()).toBe(START);
  });
});
