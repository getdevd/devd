import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { badReply, fakeWorker, noAnswer, notRun } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const restores: (() => void)[] = [];
afterEach(() => {
  for (const r of restores.splice(0)) r();
});

type Answer = boolean | "notRun" | "noAnswer" | "badReply" | "throw";
type HqMode = boolean | "throw" | "never-installed" | "never-login";

function world(machines: string[] = ["w1"]) {
  const dir = tempDir();
  const lockDir = join(dir, "locks");
  const dbPath = join(dir, "devd.db");
  const clock = new FakeClock(1_000_000);
  const warnings: string[] = [];
  const hq: { calls: number; loggedIn: HqMode } = { calls: 0, loggedIn: false };
  const answers: Record<string, Answer> = {};
  const loginCalls: string[] = [];
  const worker: WorkerClient = {
    ...fakeWorker([]),
    login: async (
      alias,
    ): Promise<ReturnType<WorkerClient["login"]> extends Promise<infer R> ? R : never> => {
      loginCalls.push(alias);
      const a = answers[alias] ?? false;
      if (a === "throw") throw new Error("login threw");
      if (a === "notRun") return notRun();
      if (a === "noAnswer") return noAnswer();
      if (a === "badReply") return badReply();
      return ok({ logged_in: a });
    },
  };
  const never = new Promise<boolean>(() => {});
  let entered: () => void = () => {};
  const probeEntered = () => new Promise<void>((resolve) => (entered = resolve));
  const probe = fakeProbe({
    claudeInstalled: async () => {
      hq.calls++;
      entered();
      return hq.loggedIn === "never-installed" ? never : true;
    },
    claudeLoggedIn: async () => {
      entered();
      if (hq.loggedIn === "throw") throw new Error("probe threw");
      return hq.loggedIn === "never-login" ? never : hq.loggedIn === true;
    },
  });
  /** One poll at `at` seconds past the start, with new deps over the same store and locks. */
  async function poll(at: number) {
    clock.advance(1_000_000 + at * 1000 - clock.now());
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    const mod = await import("../../../src/poll/login-check.ts").catch(() => null);
    expect(mod?.checkLogins).toBeDefined();
    try {
      await mod?.checkLogins({
        store: s.value,
        clock,
        config: { machines: Object.fromEntries(machines.map((m) => [m, { slots: 1 }])) },
        machine: {
          clock,
          logger: new MemoryLogger(clock),
          env: { PATH: "/bin" },
          which: () => "/bin/x",
          probe,
        },
        worker,
        lockDir,
        warn: (l) => warnings.push(l),
      });
    } finally {
      s.value.close();
    }
  }
  function read<T>(body: (s: Store) => T): T {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  }
  const texts = () => read((s) => s.messagesOf(["em"]).map((m) => m.text));
  const kinds = (...k: string[]) =>
    read((s) =>
      s.eventsOfKind(...k).map((e) => `${e.kind}:${JSON.stringify(e.data.machine ?? "")}`),
    );
  return {
    poll,
    probeEntered,
    read,
    texts,
    kinds,
    hq,
    answers,
    loginCalls,
    warnings,
    lockDir,
    clock,
    dbPath,
  };
}

const text = (m: string) => `devd login: Claude login missing on ${m}: run claude auth login there`;

describe("hourly check", () => {
  test.each([false, true])("runs at 0, 3600 and 7200 s only (logged out: %p)", async (out) => {
    const w = world();
    w.hq.loggedIn = !out;
    w.answers.w1 = !out;
    const counts: number[] = [];
    const hqCounts: number[] = [];
    for (const at of [0, 3599, 3600, 3601, 7200]) {
      await w.poll(at);
      counts.push(w.loginCalls.length);
      hqCounts.push(w.hq.calls);
    }
    // A flagged worker is read on each pass; HQ and the record stay hourly.
    expect(counts).toEqual(out ? [1, 2, 3, 4, 5] : [1, 1, 2, 2, 3]);
    expect(hqCounts).toEqual([1, 1, 2, 2, 3]);
    if (out) expect(w.texts()).toEqual([text("hq"), text("w1")]);
    else expect(w.texts()).toEqual([]);
    expect(w.read((s) => s.eventsOfKind("login.check")).length).toBe(3);
  });

  test("the check records hq and w1 and skips a stopped machine", async () => {
    const w = world(["w1", "w2", "w3"]);
    w.read((s) => {
      s.setMachinePower({ machine: "w2", state: "stopped", changed_at: 0, idle_polls: 0 });
      s.setMachinePower({ machine: "w3", state: "stopping", changed_at: 0, idle_polls: 0 });
    });
    await w.poll(0);
    const check = w.read((s) => s.eventsOfKind("login.check"))[0];
    expect(check?.data).toEqual({ results: { hq: "logged-out", w1: "logged-out" } });
    expect(w.loginCalls).toEqual(["w1"]);
    expect(w.kinds("login.flag")).toEqual(['login.flag:"hq"', 'login.flag:"w1"']);
  });

  test("a running machine and one with no power state are both checked", async () => {
    const w = world(["w1", "w2"]);
    w.read((s) =>
      s.setMachinePower({ machine: "w1", state: "running", changed_at: 0, idle_polls: 0 }),
    );
    await w.poll(0);
    expect(w.loginCalls).toEqual(["w1", "w2"]);
  });
});

describe("recovery", () => {
  test("w1 clears without a message; w2 is not told twice; a new failure tells again", async () => {
    const w = world(["w1", "w2"]);
    await w.poll(0);
    expect(w.texts().length).toBe(3);
    w.answers.w1 = true;
    await w.poll(3600);
    expect(w.texts().length).toBe(3);
    expect(w.kinds("login.clear")).toEqual(['login.clear:"w1"']);
    w.answers.w1 = false;
    await w.poll(7200);
    expect(w.texts()).toHaveLength(4);
  });
});

describe("not a login failure", () => {
  test.each<Answer>(["notRun", "noAnswer", "badReply"])("%s only warns", async (a) => {
    const w = world();
    w.hq.loggedIn = true;
    w.answers.w1 = a;
    await w.poll(0);
    expect(w.warnings).toHaveLength(1);
    expect(w.texts()).toEqual([]);
    expect(w.kinds("login.flag", "login.clear")).toEqual([]);
  });

  test.each<Answer>(["notRun", "noAnswer", "badReply"])(
    "%s on a flagged machine changes no message, flag or clear",
    async (a) => {
      const w = world();
      w.hq.loggedIn = true;
      await w.poll(0);
      const before = {
        texts: w.texts(),
        flags: w.kinds("login.flag"),
        clears: w.kinds("login.clear"),
      };
      w.answers.w1 = a;
      await w.poll(3600);
      expect(w.warnings).toHaveLength(1);
      expect(w.texts()).toEqual(before.texts);
      expect(w.kinds("login.flag")).toEqual(before.flags);
      expect(w.kinds("login.clear")).toEqual(before.clears);
    },
  );

  test("a check where everything fails is still recorded", async () => {
    const w = world();
    w.hq.loggedIn = "throw";
    w.answers.w1 = "notRun";
    await w.poll(0);
    expect(w.read((s) => s.eventsOfKind("login.check"))[0]?.data).toEqual({
      results: { hq: "failed", w1: "failed" },
    });
    await w.poll(3599);
    expect(w.loginCalls).toHaveLength(1);
    expect(w.hq.calls).toBe(1);
    await w.poll(3600);
    expect(w.loginCalls).toHaveLength(2);
    expect(w.hq.calls).toBe(2);
  });
});

describe("per machine", () => {
  /** Makes the next matching `addMessage` or `appendEvent` throw. */
  const spy = (name: "addMessage" | "appendEvent", when: (kind: unknown) => boolean) => {
    const originalAdd = Store.prototype.addMessage;
    const originalAppend = Store.prototype.appendEvent;
    let armed = true;
    if (name === "addMessage") {
      Store.prototype.addMessage = function (this: Store, m) {
        if (armed) {
          armed = false;
          throw new Error("addMessage threw");
        }
        return originalAdd.call(this, m);
      };
    } else {
      Store.prototype.appendEvent = function (this: Store, kind, data) {
        if (armed && when(kind)) {
          armed = false;
          throw new Error("appendEvent threw");
        }
        return originalAppend.call(this, kind, data);
      };
    }
    restores.push(() => {
      Store.prototype.addMessage = originalAdd;
      Store.prototype.appendEvent = originalAppend;
    });
  };

  test("a throwing HQ probe does not stop w1", async () => {
    const w = world();
    w.hq.loggedIn = "throw";
    await w.poll(0);
    expect(w.warnings).toHaveLength(1);
    expect(w.texts()).toEqual([text("w1")]);
  });

  test("a throwing worker call does not stop the next machine", async () => {
    const w = world(["w1", "w2"]);
    w.hq.loggedIn = true;
    w.answers.w1 = "throw";
    await w.poll(0);
    expect(w.warnings).toHaveLength(1);
    expect(w.texts()).toEqual([text("w2")]);
  });

  test("a failed insert keeps nothing and the next check tells once", async () => {
    const w = world();
    spy("addMessage", () => true);
    await w.poll(0);
    expect(w.warnings).toHaveLength(1);
    expect(w.texts()).toEqual([text("w1")]);
    expect(w.kinds("login.flag")).toEqual(['login.flag:"w1"']);
    await w.poll(3600);
    expect(w.texts().filter((t) => t === text("hq"))).toHaveLength(1);
  });

  test("a failed flag write keeps no message", async () => {
    const w = world();
    spy("appendEvent", (k) => k === "login.flag");
    await w.poll(0);
    expect(w.warnings).toHaveLength(1);
    expect(w.texts()).toEqual([text("w1")]);
    await w.poll(3600);
    expect(w.texts().filter((t) => t === text("hq"))).toHaveLength(1);
  });

  test("a failed clear write warns and a later logged-out machine still gets its message", async () => {
    const w = world(["w1", "w2"]);
    w.answers.w2 = true;
    await w.poll(0);
    expect(w.texts()).toEqual([text("hq"), text("w1")]);
    w.hq.loggedIn = true;
    w.answers.w2 = false;
    spy("appendEvent", (k) => k === "login.clear");
    await w.poll(3600);
    expect(w.warnings).toHaveLength(1);
    expect(w.texts()).toEqual([text("hq"), text("w1"), text("w2")]);
    expect(w.kinds("login.flag")).toEqual([
      'login.flag:"hq"',
      'login.flag:"w1"',
      'login.flag:"w2"',
    ]);
    expect(w.kinds("login.clear")).toEqual([]);
  });

  test("a failed final write warns and the lock is released", async () => {
    const w = world();
    spy("appendEvent", (k) => k === "login.check");
    await w.poll(0);
    expect(w.warnings).toHaveLength(1);
    expect(w.loginCalls).toHaveLength(1);
    expect(w.texts()).toHaveLength(2);
    const lock = await acquireLock(
      join(w.lockDir, "login-check.lock"),
      { timeoutMs: 0 },
      { clock: w.clock },
    );
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.value.release();
  });
});

describe("deadline and lock", () => {
  test.each<HqMode>(["never-installed", "never-login"])("%s warns once after 5 s", async (mode) => {
    const w = world();
    w.hq.loggedIn = mode;
    const started = w.probeEntered();
    const done = w.poll(0);
    await started;
    w.clock.advance(4_999);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(w.warnings).toEqual([]);
    w.clock.advance(1);
    await done;
    expect(w.warnings).toHaveLength(1);
    expect(w.texts()).toEqual([text("w1")]);
    w.hq.loggedIn = true;
    await w.poll(3700);
    expect(w.loginCalls).toHaveLength(2);
  });

  test("a held lock makes the poll do nothing, then the next poll runs", async () => {
    const w = world();
    mkdirSync(w.lockDir, { recursive: true });
    const lock = await acquireLock(
      join(w.lockDir, "login-check.lock"),
      { timeoutMs: 0 },
      { clock: w.clock },
    );
    if (!lock.ok) throw new Error("lock not taken");
    await w.poll(0);
    expect(w.loginCalls).toEqual([]);
    expect(w.hq.calls).toBe(0);
    expect(w.texts()).toEqual([]);
    expect(w.read((s) => s.listEvents())).toEqual([]);
    lock.value.release();
    await w.poll(1);
    expect(w.loginCalls).toEqual(["w1"]);
  });
});
