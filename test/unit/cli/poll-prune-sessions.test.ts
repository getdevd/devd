import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as prune from "../../../src/sessions/prune.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProviders } from "../../helpers/fake-provider.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { cleanOutsideRead, routedTransport } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T = 100 * DAY;
const OLD = T - 30 * DAY;

afterEach(() => {
  mock.restore();
});

function setup(config: Record<string, unknown> = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const dbPath = join(home, ".devd", "devd.db");
  const { factory } = fakeFactory({});
  let err = "";
  const poll = async (now: number, extra: Partial<CliDeps> = {}) => {
    const deps: CliDeps = {
      clock: new FakeClock(now),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: factory,
      reviewer: () => {
        throw new Error("a poll never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("a poll never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("a poll never ships");
      },
      readStdin: async () => "",
      ...extra,
    };
    await main(["poll"], deps);
  };
  const withStore = <R>(now: number, body: (s: Store) => R): R => {
    const s = Store.open(dbPath, new FakeClock(now));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  let n = 0;
  /** An old gone row plus a newer one of its name, so only the old row is prunable. */
  const addPair = (): string => {
    const name = `eng:p${++n}`;
    return withStore(T, (s) => {
      const base: Omit<NewSession, "session_id" | "started_at"> = {
        name,
        role: "engineer",
        card_id: null,
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "gone",
      };
      s.insertSession({ ...base, session_id: `old-${n}`, started_at: OLD });
      s.insertSession({ ...base, session_id: `new-${n}`, started_at: OLD + DAY });
      return `old-${n}`;
    });
  };
  const seed = (kind: string, at: number) => withStore(at, (s) => s.appendEvent(kind, {}));
  const count = (kind: string) => withStore(T, (s) => s.eventsOfKind(kind).length);
  const lastCheck = () =>
    withStore(T, (s) => s.eventsOfKind("sessions.prune-checked").at(-1)?.data);
  const has = (id: string) =>
    withStore(T, (s) => s.listSessions().some((r) => r.session_id === id));
  return { poll, withStore, addPair, seed, count, lastCheck, has, errText: () => err };
}

const MACHINE_CONFIG = {
  machines: {
    vm: {
      slots: 1,
      ssh: { host: "vm.tail.net", user: "dev", key: "/keys/id" },
      provider: { kind: "gce", project: "p", zone: "z", instance: "vm1", account: "a@b.c" },
    },
  },
};

/** An idle machine; the idle sweep, the stage after the prune, stops it through the provider. */
function idleMachine(t: ReturnType<typeof setup>) {
  t.withStore(T, (s) =>
    s.setMachinePower({
      machine: "vm",
      state: "running",
      changed_at: 0,
      idle_polls: 15,
      idle_since: 0,
    }),
  );
  const providers = fakeProviders({ vm1: "running" });
  const transport = routedTransport((c) =>
    ran(
      0,
      c.argv[2] === "login"
        ? '{"logged_in":true}'
        : (cleanOutsideRead(c.argv) ??
            '{"result":"ok","sessions":[],"foreign":[],"load1":0.1,"cores":4}'),
    ),
  );
  const extra = { providers: providers.factory, transport };
  const stops = () => providers.calls.filter((c) => c.method === "stop").length;
  return { extra, stops };
}

function spy() {
  return spyOn(prune, "pruneSessions");
}

describe("the hourly session prune in devd poll", () => {
  test("prunes once, skips within the hour, and prunes again with new deps", async () => {
    const t = setup();
    const first = t.addPair();
    const s1 = spy();
    await t.poll(T);
    expect(s1).toHaveBeenCalledTimes(1);
    expect(t.has(first)).toBe(false);
    expect(t.count("sessions.pruned")).toBe(1);
    expect(t.count("sessions.prune-checked")).toBe(1);
    const second = t.addPair();
    s1.mockRestore();
    const s2 = spy();
    await t.poll(T + 30 * MIN);
    expect(s2).not.toHaveBeenCalled();
    expect(t.has(second)).toBe(true);
    s2.mockRestore();
    const s3 = spy();
    await t.poll(T + 61 * MIN);
    expect(s3).toHaveBeenCalledTimes(1);
    expect(t.has(second)).toBe(false);
  });

  test("the gate is at least one hour", async () => {
    const t = setup();
    t.seed("sessions.prune-checked", T);
    const s = spy();
    await t.poll(T + 60 * MIN - 1000);
    expect(s).not.toHaveBeenCalled();
    await t.poll(T + 60 * MIN);
    expect(s).toHaveBeenCalledTimes(1);
  });

  test("the newest prune-checked event counts, whatever its order", async () => {
    const t = setup();
    t.seed("sessions.prune-checked", T - 30 * MIN);
    t.seed("sessions.prune-checked", T - 120 * MIN);
    const s = spy();
    await t.poll(T);
    expect(s).not.toHaveBeenCalled();
    const u = setup();
    u.seed("sessions.prune-checked", T - 120 * MIN);
    u.seed("sessions.prune-checked", T - 61 * MIN);
    await u.poll(T);
    expect(s).toHaveBeenCalledTimes(1);
  });

  test("a sessions.pruned event never gates the stage", async () => {
    // [age of the pruned event, age of an older prune-checked event or null]
    const cases: [number, number | null][] = [
      [10 * MIN, null],
      [90 * MIN, null],
      [10 * MIN, 61 * MIN],
    ];
    for (const [pruned, checked] of cases) {
      const t = setup();
      t.seed("sessions.pruned", T - pruned);
      if (checked !== null) t.seed("sessions.prune-checked", T - checked);
      const s = spy();
      await t.poll(T);
      expect(s).toHaveBeenCalledTimes(1);
      expect(t.count("sessions.prune-checked")).toBe(checked === null ? 1 : 2);
      s.mockRestore();
    }
  });

  test("nothing prunable still writes the check and gates the next poll", async () => {
    const t = setup();
    const s = spy();
    await t.poll(T);
    expect(t.count("sessions.pruned")).toBe(0);
    expect(t.count("sessions.prune-checked")).toBe(1);
    await t.poll(T + 30 * MIN);
    expect(s).toHaveBeenCalledTimes(1);
  });

  test("a worker does not run the stage", async () => {
    const t = setup({ hq: { host: "h", user: "u", key: "k" } });
    t.addPair();
    const s = spy();
    await t.poll(T);
    expect(s).not.toHaveBeenCalled();
    expect(t.count("sessions.prune-checked")).toBe(0);
  });

  test("a throw in pruneSessions writes a failed check, and the next poll waits the hour", async () => {
    const t = setup(MACHINE_CONFIG);
    const vm = idleMachine(t);
    const id = t.addPair();
    const s = spy().mockRejectedValueOnce(new Error("boom"));
    await t.poll(T, vm.extra);
    expect(vm.stops()).toBe(1);
    expect(t.errText()).toContain("session prune: boom");
    expect(t.has(id)).toBe(true);
    expect(t.count("sessions.prune-checked")).toBe(1);
    expect(t.lastCheck()).toMatchObject({ failed: true, error: "boom" });
    await t.poll(T + 10 * MIN, vm.extra);
    expect(s).toHaveBeenCalledTimes(1);
    expect(t.has(id)).toBe(true);
    await t.poll(T + 61 * MIN, vm.extra);
    expect(s).toHaveBeenCalledTimes(2);
    expect(t.has(id)).toBe(false);
    expect(t.count("sessions.prune-checked")).toBe(2);
  });

  test("a failed check append keeps the deleted rows, and the next poll retries", async () => {
    const t = setup(MACHINE_CONFIG);
    const vm = idleMachine(t);
    const id = t.addPair();
    const real = Store.prototype.appendEvent;
    const inject = spyOn(Store.prototype, "appendEvent").mockImplementation(function (
      this: Store,
      kind: string,
      data: Record<string, never>,
    ) {
      if (kind === "sessions.prune-checked") throw new Error("append failed");
      return real.call(this, kind, data);
    });
    const s = spy();
    await t.poll(T, vm.extra);
    expect(vm.stops()).toBe(1);
    inject.mockRestore();
    expect(t.errText()).toContain("session prune: append failed");
    expect(t.has(id)).toBe(false);
    expect(t.count("sessions.prune-checked")).toBe(0);
    await t.poll(T + MIN, vm.extra);
    expect(s).toHaveBeenCalledTimes(2);
    expect(t.count("sessions.pruned")).toBe(1);
    expect(t.count("sessions.prune-checked")).toBe(1);
  });

  test("a failed deleteSessions leaves the rows and writes a failed check", async () => {
    const t = setup(MACHINE_CONFIG);
    const vm = idleMachine(t);
    const id = t.addPair();
    const inject = spyOn(Store.prototype, "deleteSessions").mockImplementation(() => {
      throw new Error("delete failed");
    });
    const s = spy();
    await t.poll(T, vm.extra);
    expect(vm.stops()).toBe(1);
    inject.mockRestore();
    expect(t.errText()).toContain("session prune: delete failed");
    expect(t.has(id)).toBe(true);
    expect(t.count("sessions.prune-checked")).toBe(1);
    expect(t.lastCheck()).toMatchObject({ failed: true, error: "delete failed" });
    await t.poll(T + 10 * MIN, vm.extra);
    expect(s).toHaveBeenCalledTimes(1);
    await t.poll(T + 61 * MIN, vm.extra);
    expect(s).toHaveBeenCalledTimes(2);
    expect(t.has(id)).toBe(false);
    expect(t.count("sessions.prune-checked")).toBe(2);
  });

  test("overlapping polls: the second exits at once, so the prune deletes once and writes one check", async () => {
    const t = setup();
    const id = t.addPair();
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const real = prune.pruneSessions;
    let reached = () => {};
    let pausedNow = false;
    reached = () => {
      pausedNow = true;
    };
    let calls = 0;
    spy().mockImplementation(async (...args: Parameters<typeof real>) => {
      const found = await real(...args);
      if (++calls === 1) {
        reached();
        await gate;
      }
      return found;
    });
    let ended = false;
    // Timers are banned in unit tests, so a wait counts event-loop turns and gives up at 5000.
    const waitFor = async (done: () => boolean, what: string) => {
      for (let turn = 0; !done(); turn++) {
        if (turn >= 5_000) throw new Error(`${what} did not happen in 5000 turns`);
        await new Promise<void>((r) => setImmediate(r));
      }
    };
    void t.poll(T).finally(() => {
      ended = true;
    });
    try {
      await waitFor(() => pausedNow || ended, "poll B reaching the pause");
      expect(calls).toBe(1);
      await t.poll(T);
    } finally {
      release();
      // A stalled poll is not awaited past the bound: the wait throws instead of hanging.
      await waitFor(() => ended, "poll B ending");
    }
    // One poll pass at a time: the second pass finds poll.lock held, logs one line and writes nothing.
    expect(t.errText()).toContain("another poll pass holds poll.lock");
    expect(t.has(id)).toBe(false);
    expect(t.count("sessions.pruned")).toBe(1);
    expect(t.count("sessions.prune-checked")).toBe(1);
    const checks = t.withStore(T, (s) => s.eventsOfKind("sessions.prune-checked"));
    expect(checks.filter((e) => e.data.failed !== true)).toHaveLength(1);
  });
});
