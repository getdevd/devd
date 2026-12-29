import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import * as tellModule from "../../../src/cli/messages.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import type {
  SessionError,
  SessionRef,
  SessionRunner,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import {
  depsFor,
  HQ_SSH,
  HqWorld,
  homeWith,
  run,
  SESSION_ENV,
  SID,
} from "../../helpers/hq-world.ts";
import * as box from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_000_000;
const PROMPT = JSON.stringify({ prompt: "hello" });
const REASON = "This session is being stopped as idle; the TL decides whether to resume it.";
const BLOCK = { decision: "block", reason: REASON };
/** What the hook prints for a prompt it lets through: nothing, or the delivery of messages. */
const blocked = (out: string) => out !== "" && JSON.parse(out).decision === "block";

type Path = "local" | "worker";

function world(path: Path) {
  const clock = new FakeClock(START);
  const hq = new HqWorld(clock);
  const home = path === "worker" ? homeWith({ hq: HQ_SSH }) : hq.home;
  const prompt = (stdin = PROMPT) =>
    run(["hook", "UserPromptSubmit"], {
      home,
      clock,
      env: SESSION_ENV,
      ...(path === "worker" ? { transport: hq } : {}),
      stdin,
    });
  const idle = () => hq.store((s) => s.setIdleSince(SID, 5));
  const mark = (recheck: (s: Store) => boolean = () => true) =>
    hq.store((s) => {
      expect(typeof s.markStopping).toBe("function");
      return s.markStopping(SID, () => recheck(s));
    });
  const resume = () =>
    hq.store((s) => {
      s.recordSessionExit(SID, "stop");
      s.markSessionResumed(SID);
    });
  return { clock, hq, prompt, idle, mark, resume };
}

describe.each<Path>(["local", "worker"])(
  "a prompt to a session marked as stopping, %s path",
  (path) => {
    test("is refused and keeps idle_since; before the mark it clears idle_since; after a resume it is accepted", async () => {
      const w = world(path);
      w.idle();
      // A prompt before the recheck clears idle_since, so the recheck fails and nothing is set.
      expect((await w.prompt()).out).toBe("");
      expect(w.hq.row()?.idle_since).toBeNull();
      expect(w.mark((s) => s.getSession(SID)?.idle_since != null)).toBe(false);
      expect(w.hq.row()?.stopping_since).toBeNull();
      // A prompt after the mark is refused.
      w.idle();
      expect(w.mark((s) => s.getSession(SID)?.idle_since != null)).toBe(true);
      const res = await w.prompt();
      expect(res.code).toBe(0);
      expect(JSON.parse(res.out)).toEqual(BLOCK);
      expect(w.hq.row()).toMatchObject({ idle_since: 5, stopping_since: START });
      w.resume();
      expect(w.hq.row()?.stopping_since).toBeNull();
      expect(blocked((await w.prompt()).out)).toBe(false);
      expect(w.hq.row()?.idle_since).toBeNull();
    });

    test("a blocked prompt shows no pending message and acks nothing", async () => {
      const w = world(path);
      w.hq.tell("look");
      w.mark();
      expect(JSON.parse((await w.prompt()).out)).toEqual(BLOCK);
      expect(w.hq.store((s) => s.pendingMessages(["eng:MOX-1"]))).toHaveLength(1);
    });
  },
);

describe("the prompt op", () => {
  test("answers stopping: true when marked, and a clear column answers as before", async () => {
    const w = world("worker");
    w.idle();
    w.mark();
    const marked = await w.prompt();
    expect(JSON.parse(marked.out)).toEqual(BLOCK);
    expect(w.hq.replies.at(-1)).toContain('"stopping":true');
    w.hq.store((s) => {
      expect(typeof s.clearStopping).toBe("function");
      s.clearStopping(SID);
    });
    await w.prompt();
    expect(w.hq.replies.at(-1)).not.toContain("stopping");
  });
});

describe("HQ unreachable", () => {
  test("the prompt hook lets the prompt through", async () => {
    const w = world("worker");
    w.mark();
    w.hq.failIf = () => ({ kind: "unreachable", detail: "connection refused" });
    const res = await w.prompt();
    expect(res.code).toBe(0);
    expect(blocked(res.out)).toBe(false);
  });
});

describe("markStopping and clearStopping", () => {
  test("a recheck that fails sets nothing; one that passes sets once", () => {
    const w = world("local");
    expect(w.mark(() => false)).toBe(false);
    expect(w.hq.row()?.stopping_since).toBeNull();
    expect(w.mark()).toBe(true);
    expect(w.hq.row()?.stopping_since).toBe(START);
    // A second mark does not move it, and does not run the recheck again.
    w.clock.advance(5);
    expect(w.mark(() => true)).toBe(false);
    expect(w.hq.row()?.stopping_since).toBe(START);
  });

  test("a stop consumer sees the mark only after the recheck passed", () => {
    const w = world("local");
    const stopped: string[] = [];
    const stop = () => {
      const marked = w.hq.store((s) => {
        expect(typeof s.markStopping).toBe("function");
        return s.markStopping(SID, () => true);
      });
      if (marked) stopped.push(SID);
    };
    stop();
    stop();
    expect(stopped).toEqual([SID]);
  });

  test("a spawn leaves the column clear and a resume clears it", () => {
    const w = world("local");
    expect(w.hq.row()?.stopping_since).toBeNull();
    w.mark();
    expect(w.hq.row()?.stopping_since).toBe(START);
    w.resume();
    expect(w.hq.row()?.stopping_since).toBeNull();
  });

  test("a gone session cannot be marked", () => {
    const w = world("local");
    w.hq.store((s) => s.recordSessionExit(SID, "stop"));
    expect(w.mark()).toBe(false);
  });
});

describe("a prompt and the mark on two connections", () => {
  const saved = process.env.DEVD_TEST_BUSY_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.DEVD_TEST_BUSY_MS;
    else process.env.DEVD_TEST_BUSY_MS = saved;
  });

  function two() {
    expect(typeof Store.prototype.acceptPrompt).toBe("function");
    const w = world("local");
    w.idle();
    const path = join(w.hq.home, ".devd", "devd.db");
    process.env.DEVD_TEST_BUSY_MS = "0";
    const open = () => {
      const o = Store.open(path, w.clock);
      if (!o.ok) throw new Error(o.error.kind);
      return o.value;
    };
    return { w, a: open(), b: open() };
  }
  const recheck = (s: Store) => () => s.getSession(SID)?.idle_since != null;

  test("prompt first: the prompt is accepted and the mark is not set", () => {
    const { a, b } = two();
    expect(b.acceptPrompt(SID)).toBe(true);
    expect(a.markStopping(SID, recheck(a))).toBe(false);
    expect(a.getSession(SID)).toMatchObject({ idle_since: null, stopping_since: null });
    a.close();
    b.close();
  });

  test("mark first: the mark is set and the prompt is refused", () => {
    const { a, b } = two();
    expect(a.markStopping(SID, recheck(a))).toBe(true);
    expect(b.acceptPrompt(SID)).toBe(false);
    expect(a.getSession(SID)).toMatchObject({ idle_since: 5, stopping_since: START });
    a.close();
    b.close();
  });

  test("a prompt cannot slip in between the recheck and the mark", () => {
    const { a, b } = two();
    let inner: unknown = null;
    const set = a.markStopping(SID, () => {
      const idle = recheck(a)();
      // The other connection cannot take its lock while the mark transaction holds it.
      try {
        inner = b.acceptPrompt(SID);
      } catch (e) {
        inner = e;
      }
      return idle;
    });
    expect(inner).toBeInstanceOf(Error);
    expect(set).toBe(true);
    expect(b.acceptPrompt(SID)).toBe(false);
    a.close();
    b.close();
  });

  test("the mark cannot slip in between a prompt's read and its write", () => {
    const { a, b } = two();
    let inner: unknown = null;
    // The seam runs inside the real prompt transaction, after it read the column.
    const accepted = a.acceptPrompt(SID, () => {
      try {
        inner = b.markStopping(SID, () => true);
      } catch (e) {
        inner = e;
      }
    });
    expect(inner).toBeInstanceOf(Error);
    expect(accepted).toBe(true);
    expect(a.getSession(SID)).toMatchObject({ idle_since: null, stopping_since: null });
    expect(b.markStopping(SID, recheck(b))).toBe(false);
    a.close();
    b.close();
  });
});

/** A pane that holds the typed text until Enter, then hands the text to `submit`. */
class PaneRunner implements SessionRunner {
  #typed: string | null = null;
  readonly #submit: (text: string) => Promise<void>;
  constructor(submit: (text: string) => Promise<void>) {
    this.#submit = submit;
  }
  async pane() {
    return ok(this.#typed === null ? box.EMPTY : box.boxOf(this.#typed));
  }
  async activity() {
    return ok({ quiet_s: 0, tool_running: false });
  }
  async sendKeys(_ref: SessionRef, keys: "Enter" | { readonly text: string }) {
    if (keys === "Enter") {
      const text = this.#typed ?? "";
      this.#typed = null;
      await this.#submit(text);
    } else this.#typed = keys.text;
    return ok(undefined);
  }
  async resume() {
    return ok(undefined);
  }
  async stop(): Promise<Result<StopOutcome, SessionError>> {
    return ok("stopped");
  }
  status = async (): Promise<never> => {
    throw new Error("unused");
  };
  start = this.status;
  usage = this.status;
  buckets = this.status;
  idle = this.status;
  machineSessions = this.status;
  outsideWork = this.status;
  detach = this.status;
  once = this.status;
}

describe("pane typing by devd tell --pane", () => {
  const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  /** A pane that holds the typed text until Enter, then hands the text to the prompt hook. */
  async function typeInto(stopping: boolean) {
    const clock = new FakeClock(START);
    const home = homeWith({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } });
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: A,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    store.setIdleSince(A, 5);
    expect(typeof store.markStopping).toBe("function");
    if (stopping) expect(store.markStopping(A, () => true)).toBe(true);
    store.close();
    let hook = "";
    const runner = new PaneRunner(async (text) => {
      hook = (
        await run(["hook", "UserPromptSubmit"], {
          home,
          clock,
          env: {
            DEVD_SESSION_SECRET: "test-secret",
            DEVD_SESSION_ID: A,
            DEVD_ROLE: "engineer",
            DEVD_CARD: "A-1",
          },
          stdin: JSON.stringify({ prompt: text }),
        })
      ).out;
    });
    let out = "";
    const deps: CliDeps = {
      ...depsFor(
        { home, clock },
        (t) => (out += t),
        () => {},
      ),
      runner: () => runner,
    };
    // A base without the change has no such export: fail by assertion, not at load.
    expect(tellModule.tellCommandWith).toBeDefined();
    const code = await tellModule.tellCommandWith(async () => {})(
      ["eng:A-1", "run it", "--pane"],
      deps,
    );
    const idle = Store.open(dbPath, clock);
    if (!idle.ok) throw new Error(idle.error.kind);
    const idleSince = idle.value.getSession(A)?.idle_since;
    idle.value.close();
    return { code, out, hook, idleSince };
  }

  test("is refused by the prompt hook when the session is marked", async () => {
    const r = await typeInto(true);
    expect(r.out).toBe("typed\n");
    expect(JSON.parse(r.hook)).toEqual(BLOCK);
    expect(r.idleSince).toBe(5);
  });

  test("is accepted by the prompt hook when the mark is clear", async () => {
    const r = await typeInto(false);
    expect(r.out).toBe("typed\n");
    expect(blocked(r.hook)).toBe(false);
    expect(r.idleSince).toBeNull();
  });
});

describe("migration", () => {
  test("a database from before the column opens with the column clear", () => {
    const path = join(tempDir(), "d.db");
    const db = new Database(path);
    const before = MIGRATIONS.filter((m) => m.version <= 51);
    for (const m of before) db.run(m.sql);
    db.run("PRAGMA user_version = 51");
    db.run(
      `INSERT INTO sessions (session_id, name, role, machine, runtime, handle, cwd, status, started_at)
       VALUES ('old', 'em', 'em', 'hq', 'fake', 'h', '/w', 'running', 5)`,
    );
    db.close();
    const opened = Store.open(path, new FakeClock(9_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    const s = opened.value;
    expect(typeof s.acceptPrompt).toBe("function");
    expect(s.getSession("old")).toMatchObject({ name: "em", stopping_since: null });
    expect(s.acceptPrompt("old")).toBe(true);
    expect(s.markStopping("old", () => true)).toBe(true);
    s.close();
  });
});
