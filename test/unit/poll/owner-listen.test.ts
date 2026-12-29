import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { OwnerReplyDeps } from "../../../src/poll/owner-reply.ts";
import type { OwnerReply } from "../../../src/poll/owner-transport.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeOwnerHttp } from "../../helpers/fake-owner-http.ts";
import { reply, ScriptedOwnerTransport } from "../../helpers/scripted-owner-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the module inside the test, so a base without the listener fails by assertion. */
async function replyModule() {
  const mod = await import("../../../src/poll/owner-reply.ts").catch(() => null);
  expect(mod?.listenOwnerReplies).toBeDefined();
  if (mod === null || mod.listenOwnerReplies === undefined) throw new Error("no listener");
  return mod;
}
async function readOwnerReplies(deps: OwnerReplyDeps): Promise<void> {
  await (await replyModule()).readOwnerReplies(deps);
}
async function listenOwnerReplies(deps: OwnerReplyDeps, stopped?: () => boolean) {
  return (await replyModule()).listenOwnerReplies(deps, stopped);
}

const NOW = 1_800_000_000_000;
const EM = "00000000-0000-4000-8000-000000000001";

/** A clock whose timers fire at once and remember how long they were asked to wait. */
class QuickClock extends FakeClock {
  readonly delays: number[] = [];
  override timer(ms: number, fn: () => void): () => void {
    this.delays.push(ms);
    queueMicrotask(fn);
    return () => {};
  }
}

const press = (id: number, ask: number, answer: "Yes" | "No" = "Yes"): OwnerReply =>
  reply(id, { text: null, replyTo: null, press: { ask, answer } });

/**
 * A clock whose timers fire at once, but not the 10 s and 35 s deadlines of the HTTP transport:
 * those only cancel a call that took too long.
 */
class ListenClock extends QuickClock {
  override timer(ms: number, fn: () => void): () => void {
    if (ms === 10_000 || ms === 35_000) return () => {};
    return super.timer(ms, fn);
  }
}

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

/** A runner that no stage may call: only its construction is allowed. */
const stubRunner: SessionRunner = {
  start: unexpected,
  usage: unexpected,
  buckets: unexpected,
  idle: unexpected,
  pane: unexpected,
  sendKeys: unexpected,
  machineSessions: unexpected,
  outsideWork: unexpected,
  detach: unexpected,
  once: unexpected,
  status: unexpected,
  stop: unexpected,
  resume: unexpected,
  activity: unexpected,
};

function world() {
  const home = tempDir();
  mkdirSync(join(home, "locks"));
  const dbPath = join(home, "devd.db");
  const clock = new QuickClock(NOW);
  const open = () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error("store");
    return opened.value;
  };
  const store = open();
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "Ship it?",
  });
  store.appendEvent("owner.push", { message: ask, telegram: 900 });
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: EM,
    cwd: home,
    status: "running",
    started_at: NOW - 1000,
  });
  store.setIdleSince(EM, NOW);
  const typed: string[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    status: async () => ok("running"),
    stop: unexpected,
    resume: unexpected,
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
  };
  const waitsDir = join(home, "waits");
  mkdirSync(waitsDir);
  const life: LifecycleDeps = {
    store,
    runner,
    clock,
    lockDir: join(home, "locks"),
    rolesDir: home,
    waitsDir,
    typeInto: async (_row, text) => {
      typed.push(text);
      return null;
    },
  };
  const reader = new Database(dbPath, { readonly: true });
  const countSql = "SELECT COUNT(*) AS n FROM events WHERE kind = 'owner.reply'";
  const offsetSql =
    "SELECT data FROM events WHERE kind = 'owner.reply-offset' ORDER BY id DESC LIMIT 1";
  const seen = () => ({
    replies: reader.query<{ n: number }, []>(countSql).get() ?? { n: -1 },
    offset: reader.query<{ data: string }, []>(offsetSql).get()?.data,
  });
  const transport = new ScriptedOwnerTransport();
  const calls = transport.calls;
  const queue = transport.queue;
  const warnings: string[] = [];
  const log: string[] = [];
  const deps: OwnerReplyDeps = {
    store,
    clock,
    config: { owner_push: { transport_url: "http://owner.test" } },
    env: {},
    lockDir: join(home, "locks"),
    warn: (l) => warnings.push(l),
    transport,
    wake: async (to) => {
      await recoverFor(to, life, {});
    },
  };
  return {
    home,
    store,
    open,
    ask,
    clock,
    typed,
    seen,
    queue,
    transport,
    calls,
    warnings,
    log,
    deps,
    answers: () => store.messagesOf(["owner"]).filter((m) => m.reply_to !== null),
    offset: () => store.newestEventOfKind("owner.reply-offset")?.data.offset,
  };
}

/** Runs the listener until `calls` updates calls were made. */
function listenFor(w: ReturnType<typeof world>, calls: number, deps = w.deps) {
  return listenOwnerReplies(deps, () => w.calls.length >= calls);
}

describe("the lock", () => {
  test("a poll skips its reply stage while the listener holds the lock, then reads", async () => {
    const w = world();
    w.queue.push(press(1, w.ask));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let stop = false;
    let entered: () => void = () => {};
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const held: OwnerReplyDeps = {
      ...w.deps,
      transport: {
        send: (item) => w.transport.send(item),
        receive: async (cursor) => {
          entered();
          await gate;
          return ok({ replies: [], next: cursor });
        },
      },
    };
    const listener = listenOwnerReplies(held, () => stop);
    try {
      // The listener enters the receive call at once; the handshake ends when it does.
      await Promise.race([inside, listener]);
      await readOwnerReplies(w.deps);
      expect(w.calls).toEqual([]);
      expect(w.answers()).toHaveLength(0);
      expect(w.warnings.some((l) => l.includes("skipped"))).toBe(true);
      // A second listener exits at once.
      expect(await listenOwnerReplies(w.deps, () => true)).toBe("held");
    } finally {
      stop = true;
      release();
      await listener;
    }
    expect(await listener).toBe("stopped");
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
  });

  test("after the holder exits, the next pass reads replies", async () => {
    const w = world();
    w.queue.push(press(1, w.ask));
    const lock = await acquireLock(
      join(w.home, "locks", "owner-reply.lock"),
      { timeoutMs: 0 },
      { clock: w.clock },
    );
    if (!lock.ok) throw new Error("lock");
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(0);
    lock.value.release();
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
  });

  test("two readers with their own database connections and lock handles store one answer", async () => {
    const w = world();
    w.queue.push(press(1, w.ask));
    const other = w.open();
    await Promise.all([
      readOwnerReplies(w.deps),
      readOwnerReplies({ ...w.deps, store: other }),
      listenFor(w, 1, { ...w.deps, store: other }),
    ]);
    expect(w.answers()).toHaveLength(1);
    expect(w.seen().replies.n).toBe(1);
  });
});

describe("commit before the calls", () => {
  test("a fake Telegram that throws on every call leaves the answer stored", async () => {
    const w = world();
    w.queue.push(press(1, w.ask));
    const atCall: { replies: number; offset: string | undefined }[] = [];
    const probe = () => {
      const s = w.seen();
      atCall.push({ replies: s.replies.n, offset: s.offset });
    };
    w.transport.settled = async () => {
      probe();
      throw new Error("transport is down");
    };
    await readOwnerReplies({
      ...w.deps,
      wake: async () => {
        probe();
        throw new Error("wake failed");
      },
    });
    expect(w.answers()).toHaveLength(1);
    expect(w.offset()).toBe(2);
    expect(atCall).toHaveLength(2);
    for (const c of atCall) expect(c).toEqual({ replies: 1, offset: '{"offset":2}' });
    expect(w.warnings.some((l) => l.includes("transport is down"))).toBe(true);
  });

  test("a failure between the answer and the offset keeps neither; the replay stores one", async () => {
    const w = world();
    w.queue.push(press(1, w.ask));
    const real = w.store.appendEvent.bind(w.store);
    let fail = true;
    w.store.appendEvent = (kind, data) => {
      if (kind === "owner.reply-offset" && fail) throw new Error("disk full");
      return real(kind, data);
    };
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(0);
    expect(w.seen().replies.n).toBe(0);
    expect(w.offset()).toBeUndefined();
    fail = false;
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
    expect(w.offset()).toBe(2);
  });
});

describe("the listen loop", () => {
  test("calls getUpdates with timeout 25 and calls again at once on an empty list", async () => {
    const w = world();
    await listenFor(w, 3);
    expect(w.calls.map((c) => c.timeout)).toEqual([25, 25, 25]);
    expect(w.clock.delays).toEqual([]);
  });

  test("a failing getUpdates backs off 1 s, doubling to 30 s, keeps the lock and recovers", async () => {
    const w = world();
    w.queue.push(press(1, w.ask));
    let failures = 8;
    const during: boolean[] = [];
    const flaky: OwnerReplyDeps = {
      ...w.deps,
      transport: {
        send: (item) => w.transport.send(item),
        receive: async (cursor, options) => {
          if (failures-- > 0) {
            const lock = await acquireLock(
              join(w.home, "locks", "owner-reply.lock"),
              { timeoutMs: 0 },
              { clock: w.clock },
            );
            during.push(lock.ok);
            if (lock.ok) lock.value.release();
            if (failures % 2 === 0) throw new Error("network down");
            return err("answered status 502");
          }
          return w.transport.receive(cursor, options);
        },
      },
    };
    await listenOwnerReplies(flaky, () => w.answers().length > 0);
    expect(w.clock.delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(during.every((held) => !held)).toBe(true);
    expect(w.answers()).toHaveLength(1);
    expect(w.offset()).toBe(2);
  });

  test("a batch with an unrelated update, a malformed callback and a press stores the press", async () => {
    const w = world();
    const none = { text: null, replyTo: null, skipped: true };
    w.queue.push(reply(5, none), reply(6, none), press(7, w.ask));
    await listenFor(w, 2);
    expect(w.answers()).toHaveLength(1);
    expect(w.offset()).toBe(8);
    expect(w.warnings.filter((l) => l.includes("skipped"))).toHaveLength(2);
    expect(w.calls[1]?.offset).toBe(8);
  });
});

describe("the wake", () => {
  test("a stored press types the answer into the idle EM once, after the commit", async () => {
    const w = world();
    w.queue.push(press(1, w.ask, "No"));
    await listenFor(w, 3);
    expect(w.typed).toHaveLength(1);
    expect(w.typed[0]).toBe("devd: new message 2 from owner; run devd inbox");
  });

  test("a text reply to the pushed ask is stored and wakes the EM once; its replay types nothing", async () => {
    const w = world();
    w.queue.push(reply(4, { text: "ship it now", replyTo: 900 }));
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
    expect(w.typed).toHaveLength(1);
    expect(w.typed[0]).toBe("devd: new message 2 from owner; run devd inbox");
    w.store.appendEvent("owner.reply-offset", { offset: 0 });
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
    expect(w.typed).toHaveLength(1);
  });

  test("a replay, a press on an answered ask and an unknown press type nothing", async () => {
    const w = world();
    w.queue.push(press(1, w.ask));
    await readOwnerReplies(w.deps);
    expect(w.typed).toHaveLength(1);
    // The replay: the same update returns from Telegram below the stored offset.
    w.store.appendEvent("owner.reply-offset", { offset: 0 });
    await readOwnerReplies(w.deps);
    w.queue.push(press(2, w.ask, "No"), press(3, 99_999));
    await readOwnerReplies(w.deps);
    expect(w.answers()).toHaveLength(1);
    expect(w.typed).toHaveLength(1);
  });
});

describe("devd poll with the listener", () => {
  /** A home with a fake owner server, one ask pushed as message 900, and a CLI over it. */
  function cliWorld() {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const owner = new FakeOwnerHttp();
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        owner_push: { transport_url: owner.url },
      }),
    );
    mkdirSync(join(home, ".devd", "locks"));
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
    if (!opened.ok) throw new Error("store");
    const ask = opened.value.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "Ship it?",
    });
    opened.value.appendEvent("owner.push", { message: ask, telegram: 900 });
    opened.value.close();
    const calls: string[] = [];
    const never = (what: string) => () => {
      calls.push(what);
      throw new Error(`${what} must not run`);
    };
    let err = "";
    // Timers fire at once, so a backoff never parks the listener; each one is counted.
    const clock = new ListenClock(NOW);
    const deps = (extra: Partial<CliDeps>): CliDeps => ({
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: never("tracker"),
      reviewer: never("reviewer"),
      verifyResults: storedVerifyResults,
      runner: () => stubRunner,
      git: gitRunner,
      codeHost: never("code host"),
      readStdin: async () => "",
      ownerFetch: owner.fetch,
      ...extra,
    });
    return { home, ask, calls, deps, clock, owner, err: () => err };
  }

  test("a poll that meets the held lock skips only the reply stage; push still runs", async () => {
    const w = cliWorld();
    const lock = await acquireLock(
      join(w.home, ".devd", "locks", "owner-reply.lock"),
      { timeoutMs: 0 },
      { clock: new FakeClock(NOW) },
    );
    if (!lock.ok) throw new Error("lock");
    try {
      const store = Store.open(join(w.home, ".devd", "devd.db"), new FakeClock(NOW));
      if (!store.ok) throw new Error("store");
      store.value.appendEvent("owner.push-start", {});
      store.value.addMessage({
        kind: "session-tell",
        type: "message",
        from: "poll",
        to: "owner",
        text: "BLOCKED: one",
      });
      store.value.close();
      const code = await main(
        ["poll"],
        w.deps({
          // Plain poll deadlines use elapsed time; immediate timers are only for listener backoff.
          clock: new FakeClock(NOW),
        }),
      );
      expect(code).toBe(0);
    } finally {
      lock.value.release();
    }
    expect(w.owner.cursors).toEqual([]);
    expect(w.owner.sent.some((m) => m.text.includes("BLOCKED: one"))).toBe(true);
    expect(w.err()).toContain("owner reply: skipped");
  });

  test("--listen stores replies without recovery, tick, session check or push", async () => {
    const w = cliWorld();
    const woken: string[] = [];
    let stop = false;
    w.owner.press(w.ask, "Yes");
    w.owner.onSend = async () => {
      w.calls.push("push");
    };
    // Cleanup calls `cancel`: every pending and later receive then ends at once.
    let cancel: () => void = () => {};
    const cancelled = new Promise<void>((r) => {
      cancel = r;
    });
    w.owner.onReceive = async () => {
      // Each call yields to the event loop, so the test timeout can fire if the wake never comes.
      await Promise.race([new Promise<void>((r) => setImmediate(r)), cancelled]);
      if (w.owner.cursors.length > 1) stop = true;
    };
    const cli = await import("../../../src/cli/poll.ts");
    expect(cli.listenCommand).toBeDefined();
    const listening = cli.listenCommand(
      w.deps({
        recoverFor: async (to) => {
          woken.push(to);
          stop = true;
          return [];
        },
      }),
      // Every failure path waits on a timer, so 1000 timers also bound a run that never wakes.
      () => stop || w.clock.delays.length > 1000,
    );
    // A real deadline that the clock double does not drive; its timer does not hold the process open.
    const limit = AbortSignal.timeout(3000);
    const deadline = new Promise<never>((_, reject) => {
      limit.addEventListener("abort", () => reject(new Error("the listener did not stop")));
    });
    try {
      expect(await Promise.race([listening, deadline])).toBe(0);
    } finally {
      // Stop, then fire every pending backoff timer of the fake clock until the listener ends.
      stop = true;
      cancel();
      let ended = false;
      void listening.then(
        () => {
          ended = true;
        },
        () => {
          ended = true;
        },
      );
      for (let turn = 0; turn < 100 && !ended; turn++) {
        w.clock.advance(60_000);
        await new Promise<void>((r) => setImmediate(r));
      }
      expect(ended).toBe(true);
      await listening;
    }
    expect(woken).toEqual([]);
    expect(w.owner.cursors.length).toBeGreaterThanOrEqual(1);
    expect(new Set(w.owner.timeouts)).toEqual(new Set([25]));
    expect(w.calls).toEqual([]);
    const stored = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
    if (!stored.ok) throw new Error("store");
    expect(stored.value.messagesOf(["owner"]).filter((m) => m.reply_to === w.ask)[0]?.text).toBe(
      "Yes",
    );
    stored.value.close();
  });
});
