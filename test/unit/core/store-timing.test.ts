import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storeCallTimes, timeMethods } from "../../../src/core/store-timing.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BOOM = new Error("boom");

/** A new class whose methods are timed with `now`. Tests compare call counts before and after. */
function counterClass(now?: () => number) {
  class Counter {
    #n = 0;
    add(k: number): number {
      this.#n += k;
      return this.#n;
    }
    twice(k: number): number {
      this.add(k);
      return this.add(k);
    }
    fail(): never {
      throw BOOM;
    }
    get value(): number {
      return this.#n;
    }
  }
  timeMethods(Counter.prototype, now);
  return Counter;
}

const calls = (method: string): number => storeCallTimes().get(method)?.calls ?? 0;

describe("timeMethods", () => {
  test("counts each outside call once, keeps this, results and private fields", () => {
    const Counter = counterClass();
    const c = new Counter();
    expect(c.add(2)).toBe(2);
    // `twice` calls `add` inside itself: those inner calls are not counted.
    expect(c.twice(3)).toBe(8);
    expect(c.value).toBe(8);
    const before = { add: calls("add"), twice: calls("twice") };
    c.add(1);
    c.twice(1);
    expect(calls("add") - before.add).toBe(1);
    expect(calls("twice") - before.twice).toBe(1);
    expect(c).toBeInstanceOf(Counter);
    expect(c.add).toBe(c.add);
  });

  test("a method that throws still counts, and its error is the same instance", () => {
    const c = new (counterClass())();
    const before = calls("fail");
    let thrown: unknown = null;
    try {
      c.fail();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(BOOM);
    expect(calls("fail") - before).toBe(1);
  });

  test("a spy on an instance sees the calls, including those from other methods", () => {
    const c = new (counterClass())();
    const spy = spyOn(c, "add");
    c.twice(1);
    expect(spy).toHaveBeenCalledTimes(2);
    c.add = () => 99;
    expect(c.add(1)).toBe(99);
  });

  test("a clock that throws never skips the call or changes its result or error", () => {
    for (const failOn of [1, 2]) {
      let reads = 0;
      const clock = (): number => {
        reads += 1;
        if (reads % 2 === (failOn === 1 ? 1 : 0)) throw new Error("clock");
        return reads;
      };
      const c = new (counterClass(clock))();
      expect(c.add(2)).toBe(2);
      expect(c.add(3)).toBe(5);
      let thrown: unknown = null;
      try {
        c.fail();
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBe(BOOM);
    }
  });

  test("a clock that calls a timed method is not timed again", () => {
    let reads = 0;
    let c: { add(k: number): number } | null = null;
    const clock = (): number => {
      reads += 1;
      c?.add(0);
      return reads;
    };
    c = new (counterClass(clock))();
    const before = calls("add");
    expect(c.add(4)).toBe(4);
    expect(reads).toBe(2);
    expect(calls("add") - before).toBe(1);
    expect(c.add(1)).toBe(5);
    expect(calls("add") - before).toBe(2);
  });

  test("a store wrapped by forwarding proxies keeps transactions and rollback", () => {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error("open failed");
    // The same shapes the poll uses: a proxy that binds methods, inside one that forwards them.
    const bind = (s: Store): Store =>
      new Proxy(s, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const forward = (s: Store): Store =>
      new Proxy(s, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => value.apply(target, args);
        },
      });
    const store = forward(bind(opened.value));
    const before = calls("atomically");
    store.atomically(() => store.appendEvent("kept.test", {}));
    let thrown: unknown = null;
    try {
      store.atomically(() => {
        store.appendEvent("rolled.test", {});
        throw BOOM;
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(BOOM);
    expect(calls("atomically") - before).toBe(2);
    expect(store.eventsOfKind("kept.test")).toHaveLength(1);
    expect(store.eventsOfKind("rolled.test")).toHaveLength(0);
    store.close();
  });

  test("a call on a store from Store.open is counted", () => {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error("open failed");
    const store = opened.value;
    const before = calls("appendEvent");
    store.appendEvent("x.test", {});
    expect(calls("appendEvent") - before).toBe(1);
    expect(store).toBeInstanceOf(Store);
    store.close();
  });
});

describe("devd poll logs its store calls", () => {
  test("each store method used for at least 20 ms in the poll has one store_calls line", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const config: Config = {
      claude_model: "m",
      machines: {},
      projects: { p1: { repo: "/r/o/one" } },
    };
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    // A method this process has already used for a long time must get a line.
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!opened.ok) throw new Error("open failed");
    // A clock that moves 25 ms each time it is read: one call takes 25 ms.
    let t = 0;
    class Busy {
      slowMethod(): void {}
    }
    timeMethods(Busy.prototype, () => {
      t += 25;
      return t;
    });
    new Busy().slowMethod();
    opened.value.close();
    const deps: CliDeps = {
      clock: new FakeClock(100 * 24 * 60 * 60_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    await main(["poll"], deps);
    const lines: { method: string; calls: number; total_ms: number; max_ms: number }[] =
      readFileSync(join(home, ".devd", "devd.log"), "utf8")
        .split("\n")
        .filter((l) => l.includes('"store_calls"'))
        .map((l) => JSON.parse(l));
    const slow = lines.filter((l) => l.method === "slowMethod");
    expect(slow).toHaveLength(1);
    expect(slow[0]?.calls).toBe(1);
    expect(slow[0]?.total_ms).toBeGreaterThanOrEqual(20);
    // The tick pass writes a record of each of these eight reads whatever its time.
    const passReads = [
      "cardEventsOfKind",
      "getSession",
      "listBlockers",
      "needBlockerStates",
      "listSessions",
      "endedCards",
      "engineerSessionsOfCard",
      "cardsWithOpenAsk",
    ];
    for (const m of passReads) expect(lines.some((l) => l.method === m)).toBe(true);
    // The poll also writes the lines of the follow-up check and of the owner-need read whatever their time, when they ran.
    const always = [...passReads, "followupsToTell", "ownerNeedEventsOfCard"];
    const others = lines.filter((l) => !always.includes(l.method));
    for (const l of lines) expect(l.max_ms).toBeLessThanOrEqual(l.total_ms);
    for (const l of others) expect(l.total_ms).toBeGreaterThanOrEqual(20);
    expect(new Set(others.map((l) => l.method)).size).toBe(others.length);
  });
});
