import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { hookCommand } from "../../../src/cli/hook.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { findSession, type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TL = "66666666-6666-4666-8666-666666666666";
const EM = "77777777-7777-4777-8777-777777777777";
const OTHER = "99999999-9999-4999-8999-999999999999";

type Role = "tl" | "em";

const NEW_TL = "55555555-5555-4555-8555-555555555555";

/** A runner whose start and resume run `during` with the message, then succeed or fail. */
class ScriptedRunner extends StubRunner {
  during: (message: string) => Promise<void> = async () => {};
  fail = false;
  sent: string[] = [];

  async #deliver(spec: SessionSpec, ref: SessionRef): Promise<Result<SessionRef, SessionError>> {
    this.sent.push(spec.firstMessage);
    await this.during(spec.firstMessage);
    return this.fail ? err({ kind: "start-failed", detail: "scripted" }) : ok(ref);
  }
  override async start(spec?: SessionSpec) {
    if (spec === undefined) throw new Error("no spec");
    const ref = {
      sessionId: spec.sessionId ?? NEW_TL,
      name: "tl:P",
      runtime: "claude",
      handle: "h",
    };
    return this.#deliver(spec, ref);
  }
  override async resume(session: SessionRef, spec?: SessionSpec) {
    if (spec === undefined) throw new Error("no spec");
    const res = await this.#deliver(spec, session);
    return res.ok ? ok(undefined) : res;
  }
}

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000_000);
  const open = () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  };
  const store = open();
  const workdir = tempDir();
  const add = (id: string, name: string, role: Role, project = "P") =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: `h-${id}`,
      cwd: workdir,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  add(TL, "tl:P", "tl");
  add(EM, "em", "em");
  add(OTHER, "tl:Q", "tl", "Q");
  const hook = (id: string, role: Role, stdin: string) => {
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_SESSION_ID: id,
        DEVD_SESSION_SECRET: "s",
        DEVD_ROLE: role,
        DEVD_PROJECT: "P",
      },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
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
      readStdin: async () => stdin,
    };
    return hookCommand(["UserPromptSubmit"], deps);
  };
  const query = (q: string): unknown[] => {
    const db = new Database(dbPath, { strict: true });
    try {
      return db.query(q).all();
    } finally {
      db.close();
    }
  };
  const texts = () =>
    query("SELECT text, role FROM owner_prompts ORDER BY id").map((r) => JSON.stringify(r));
  const eventCount = () => query("SELECT id FROM events WHERE kind = 'owner_prompt'").length;
  const runner = new ScriptedRunner();
  const lifeDeps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    lockDir: join(home, "locks"),
    rolesDir: tempDir(),
  };
  const spawnDeps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: join(home, "locks"),
    rolesDir: tempDir(),
  };
  const spawnTl = (prompt: string) =>
    spawnSession(
      {
        target: { role: "tl", project: "P" },
        prompt,
        cwd: tempDir(),
        env: {},
        repo: null,
        sessionId: NEW_TL,
      },
      spawnDeps,
    );
  /** Ends the row of session `name` and resumes it with `message`, sent as it is. */
  const resume = (name: string, message: string) => {
    const row = findSession(store, name);
    if (row === null) throw new Error("no row");
    store.recordSessionExit(row.session_id, null);
    return resumeSession({ session: name, message, env: {}, exact: true }, lifeDeps);
  };
  return {
    store,
    hook,
    texts,
    eventCount,
    runner,
    spawnTl,
    resume,
    sha: (name: string) => store.getFirstPrompt(name),
  };
}

const typed = (id: string, prompt?: unknown) =>
  JSON.stringify({
    session_id: id,
    transcript_path: "/t.jsonl",
    cwd: "/w",
    permission_mode: "default",
    hook_event_name: "UserPromptSubmit",
    ...(prompt === undefined ? {} : { prompt }),
  });

const row = (text: string, role: Role) => JSON.stringify({ text, role });
const MSG = "the first message devd sends";
/** The SHA-256 of MSG, computed outside the code under test (`sha256sum`). */
const MSG_SHA = "2a840e109aa02bba0630dd38bacdbd36481535c49bcf41f5f9dfab244a4c56f5";

describe("owner prompt exclusion of devd's first message", () => {
  test("spawn: the first message is skipped, the same text typed later is stored", async () => {
    const t = setup();
    let seen: (string | null)[] = [];
    t.runner.during = async (m) => {
      seen = [t.sha("tl:P")];
      await t.hook(NEW_TL, "tl", typed(NEW_TL, m));
    };
    expect((await t.spawnTl(MSG)).ok).toBe(true);
    expect(t.runner.sent).toEqual([MSG]);
    expect(seen).toEqual([MSG_SHA]);
    expect(t.texts()).toEqual([]);
    expect(t.eventCount()).toBe(0);
    expect(t.sha("tl:P")).toBeNull();
    await t.hook(NEW_TL, "tl", typed(NEW_TL, MSG));
    expect(t.texts()).toEqual([row(MSG, "tl")]);
  });

  test("resume: the message is skipped, and a failed resume leaves no hash", async () => {
    const t = setup();
    let seen: (string | null)[] = [];
    t.runner.during = async (m) => {
      seen = [t.sha("tl:P")];
      await t.hook(TL, "tl", typed(TL, m));
    };
    expect((await t.resume("tl:P", MSG)).ok).toBe(true);
    expect(seen).toEqual([MSG_SHA]);
    expect(t.texts()).toEqual([]);
    expect(t.eventCount()).toBe(0);
    t.runner.during = async () => {};
    t.runner.fail = true;
    expect((await t.resume("tl:P", "another resume text")).ok).toBe(false);
    expect(t.sha("tl:P")).toBeNull();
  });

  test("a failed spawn leaves no hash, and the same text is stored", async () => {
    const t = setup();
    t.runner.fail = true;
    expect((await t.spawnTl(MSG)).ok).toBe(false);
    expect(t.sha("tl:P")).toBeNull();
    await t.hook(NEW_TL, "tl", typed(NEW_TL, MSG));
    // A failed spawn leaves no session row, so the hook stores the event only.
    expect(t.eventCount()).toBe(1);
  });

  test("a hook call of another session stores nothing and keeps the hash", async () => {
    const t = setup();
    let early: (string | null)[] = [];
    t.runner.during = async (m) => {
      await t.hook(NEW_TL, "tl", typed(OTHER, "foreign text"));
      early = [t.sha("tl:P")];
      await t.hook(NEW_TL, "tl", typed(NEW_TL, m));
    };
    expect((await t.spawnTl(MSG)).ok).toBe(true);
    expect(early).toEqual([MSG_SHA]);
    expect(t.texts()).toEqual([]);
    expect(t.eventCount()).toBe(0);
    expect(t.sha("tl:P")).toBeNull();
  });

  const delivery: [Role, string, string][] = [
    ["tl", TL, "tl:P"],
    ["em", EM, "em"],
  ];
  test.each(delivery)(
    "a resumed %s: the hook in delivery finds the hash saved",
    async (role, id, name) => {
      const t = setup();
      const seen: (string | null)[] = [];
      t.runner.during = async (m) => {
        seen.push(t.sha(name));
        await t.hook(id, role, typed(id, m));
      };
      expect((await t.resume(name, MSG)).ok).toBe(true);
      expect(seen).toEqual([MSG_SHA]);
      expect(t.texts()).toEqual([]);
      expect(t.eventCount()).toBe(0);
    },
  );

  test("two hook calls with the same text store one skip and one row", async () => {
    const t = setup();
    t.store.setFirstPrompt("tl:P", MSG_SHA);
    await Promise.all([t.hook(TL, "tl", typed(TL, MSG)), t.hook(TL, "tl", typed(TL, MSG))]);
    expect(t.texts()).toEqual([row(MSG, "tl")]);
    expect(t.eventCount()).toBe(1);
  });

  test("a different prompt first clears the hash, so the original text is stored", async () => {
    const t = setup();
    t.runner.during = async () => {
      await t.hook(TL, "tl", typed(TL, "something else"));
    };
    expect((await t.resume("tl:P", MSG)).ok).toBe(true);
    expect(t.sha("tl:P")).toBeNull();
    await t.hook(TL, "tl", typed(TL, MSG));
    expect(t.texts()).toEqual([row("something else", "tl"), row(MSG, "tl")]);
  });

  const unusable: [string, string][] = [
    ["absent prompt", typed(TL)],
    ["invalid JSON", "{not json"],
    ["empty stdin", ""],
  ];
  test.each(unusable)("%s leaves the hash and stores nothing", async (_n, stdin) => {
    const t = setup();
    t.store.setFirstPrompt("tl:P", MSG_SHA);
    await t.hook(TL, "tl", stdin);
    expect(t.sha("tl:P")).toBe(MSG_SHA);
    expect(t.texts()).toEqual([]);
    expect(t.eventCount()).toBe(0);
  });

  test("a resumed EM skips its resume message and stores the next prompt as EM", async () => {
    const t = setup();
    t.runner.during = async (m) => {
      await t.hook(EM, "em", typed(EM, m));
    };
    expect((await t.resume("em", MSG)).ok).toBe(true);
    expect(t.texts()).toEqual([]);
    await t.hook(EM, "em", typed(EM, "owner asks"));
    expect(t.texts()).toEqual([row("owner asks", "em")]);
  });
});
