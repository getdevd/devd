import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as configModule from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { MatrixCtx } from "../../../src/tick/matrix.ts";
import { tempDir } from "../../helpers/tmp.ts";

const V = "0.8.24";
const MIN = 60_000;

function configAt(home: string, tick: Record<string, unknown>, machines = ["w1", "w2"]) {
  const m: Record<string, unknown> = { hq: { slots: 4 } };
  for (const n of machines) m[n] = { slots: 2, ssh: { host: "h", user: "u", key: "/k" } };
  mkdirSync(join(home, ".devd"), { recursive: true });
  const path = join(home, ".devd", "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: m,
      projects: { o: { repo: "/r/other" }, p: { repo: "/r/devd" } },
      tick,
    }),
  );
  return configModule.loadConfig(path);
}

function rig(tickCfg: Record<string, unknown> = { release_project: "p", matrix: true }) {
  const home = tempDir();
  const clock = new FakeClock(1_000_000);
  const cfg = configAt(home, tickCfg);
  expect(cfg.ok).toBe(true);
  if (!cfg.ok) throw new Error("config refused");
  const open = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error("store");
    return s.value;
  };
  const store = open();
  const calls: string[][] = [];
  const detach: { fail: string } = { fail: "none" };
  const runner: MatrixCtx["life"]["runner"] = {
    detach: async (argv: readonly string[]) => {
      calls.push([...argv]);
      if (detach.fail === "throw") throw new Error("boom");
      if (detach.fail === "result") return err({ kind: "once-failed", detail: "no" });
      return ok(undefined);
    },
  };
  const card = (id: string, title: string, mergeTime: number | null = 100) => {
    store.upsertCard({
      card_id: CardId.parse(id),
      repo: "/r/devd",
      card_class: null,
      spawn_time: null,
      merge_time: mergeTime,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title,
      description: "",
      saved_at: 1,
    });
  };
  const installed = (version: string, machines = ["w1", "w2"]) =>
    store.appendEvent("machine.sync", {
      version,
      attempt: null,
      results: machines.map((machine) => ({ machine, result: `ok ${version}` })),
    });
  /** A tick instance: its own store handle on the same database. */
  const tick = (o: { hq?: string; store?: Store; afterRead?: () => void } = {}) => {
    const s = o.store ?? store;
    const ctx: MatrixCtx = {
      config: cfg.value,
      store: s,
      version: o.hq ?? V,
      life: { clock, runner },
      ...(o.afterRead === undefined ? {} : { matrixAfterRead: o.afterRead }),
    };
    return async (project = "p") => {
      const mod = await import("../../../src/tick/matrix.ts").catch(() => null);
      expect(mod?.launchMatrix).toBeDefined();
      await mod?.launchMatrix(ctx, project);
    };
  };
  const ev = (kind: string) => store.eventsOfKind(kind).map((e) => e.data);
  const attempts = () => ev("tick.matrix-attempt").map((d) => String(d.attempt));
  const attemptAt = (i: number): string => {
    const id = attempts()[i];
    if (id === undefined) throw new Error(`no attempt ${i}`);
    return id;
  };
  const run = (attempt: string, o: Record<string, unknown> = {}, version = V) =>
    store.appendEvent("matrix.run", {
      version,
      attempt,
      passed: 8,
      failed: 0,
      exit: 0,
      output: "/o",
      ...o,
    });
  const ready = () => {
    card("MOX-1", `Release ${V}`);
    installed(V);
  };
  return {
    attemptAt,
    home,
    clock,
    store,
    open,
    calls,
    detach,
    card,
    installed,
    tick,
    ev,
    attempts,
    run,
    ready,
  };
}

describe("the matrix launch rule", () => {
  test("launches once with the attempt id and writes the launch event", async () => {
    const r = rig();
    r.ready();
    await r.tick()();
    const id = r.attemptAt(0);
    expect(r.calls).toEqual([["matrix", "run", V, "--attempt", String(id)]]);
    expect(r.ev("tick.matrix-launch")).toEqual([{ attempt: id, launched: true, error: null }]);
    await r.tick()();
    expect(r.calls.length).toBe(1);
  });

  test("does nothing when off, for another project, or when a machine lags", async () => {
    for (const tick of [
      { release_project: "p" },
      { release_project: "p", matrix: false },
      { release_project: "o", matrix: true },
    ]) {
      const r = rig(tick);
      r.ready();
      await r.tick()("p");
      expect(r.calls.length).toBe(0);
      expect(r.attempts().length).toBe(0);
    }
    const hq = rig();
    hq.ready();
    await hq.tick({ hq: "0.8.23" })();
    const lag = rig();
    lag.card("MOX-1", `Release ${V}`);
    lag.installed(V, ["w1"]);
    await lag.tick()();
    expect(hq.calls.length + lag.calls.length).toBe(0);
    const stopped = rig();
    stopped.card("MOX-1", `Release ${V}`);
    stopped.installed(V, ["w1"]);
    stopped.store.setMachinePower({
      machine: "w2",
      state: "stopped",
      changed_at: 1,
      idle_polls: 0,
    });
    await stopped.tick()();
    expect(stopped.calls.length).toBe(1);
  });

  test("a machine downgraded after it took the release blocks the launch", async () => {
    const r = rig();
    r.ready();
    r.installed("0.8.23", ["w2"]);
    await r.tick()();
    expect(r.calls.length).toBe(0);
    r.installed(V, ["w2"]);
    await r.tick()();
    expect(r.calls.length).toBe(1);
  });

  test("a pass for another project than the release project does nothing", async () => {
    const r = rig();
    r.ready();
    await r.tick()("o");
    expect(r.calls.length).toBe(0);
  });

  test("a success stops everything; a failure allows one retry; two failures stop", async () => {
    const ok1 = rig();
    ok1.ready();
    await ok1.tick()();
    ok1.run(ok1.attemptAt(0));
    await ok1.tick()();
    expect(ok1.calls.length).toBe(1);

    for (const bad of [{ failed: 1 }, { exit: 1 }, { passed: 0 }]) {
      const r = rig();
      r.ready();
      await r.tick()();
      r.run(r.attemptAt(0), bad);
      await r.tick()();
      expect(r.calls.length).toBe(2);
      r.run(r.attemptAt(1), bad);
      await r.tick()();
      expect(r.calls.length).toBe(2);
    }
  });

  test("an open attempt blocks until 30 minutes, then counts as failed; two stop", async () => {
    const r = rig();
    r.ready();
    await r.tick()();
    r.clock.advance(30 * MIN - 1000);
    await r.tick()();
    expect(r.calls.length).toBe(1);
    r.clock.advance(1000);
    await r.tick()();
    expect(r.calls.length).toBe(2);
    r.clock.advance(31 * MIN);
    await r.tick()();
    expect(r.calls.length).toBe(2);
  });

  test("a detach error or throw closes the attempt; a restart gives one more, then none", async () => {
    for (const how of ["result", "throw"]) {
      const r = rig();
      r.ready();
      r.detach.fail = how;
      await r.tick()();
      expect(r.ev("tick.matrix-launch")[0]?.launched).toBe(false);
      await r.tick({ store: r.open() })();
      expect(r.calls.length).toBe(2);
      await r.tick({ store: r.open() })();
      expect(r.calls.length).toBe(2);
    }
  });

  test("only a matrix.run of the same version and attempt closes an open attempt", async () => {
    const r = rig();
    r.ready();
    r.store.appendEvent("tick.matrix-attempt", { version: V, attempt: "a2" });
    r.run("a1");
    r.run("a2", {}, "0.8.23");
    await r.tick()();
    expect(r.calls.length).toBe(0);
    r.run("a2", { failed: 1 });
    await r.tick()();
    expect(r.calls.length).toBe(1);
  });

  test("an unrelated success does not count: the version still gets attempt and retry", async () => {
    const r = rig();
    r.ready();
    r.run("x1", {}, "0.8.23");
    r.run("x2");
    await r.tick()();
    expect(r.calls.length).toBe(1);
    r.run(r.attemptAt(0), { failed: 2 });
    await r.tick()();
    expect(r.calls.length).toBe(2);
  });

  test("a restart keeps open, successful and timed-out attempts", async () => {
    const open = rig();
    open.ready();
    await open.tick()();
    await open.tick({ store: open.open() })();
    expect(open.calls.length).toBe(1);
    open.run(open.attemptAt(0));
    open.clock.advance(40 * MIN);
    await open.tick({ store: open.open() })();
    expect(open.calls.length).toBe(1);

    const slow = rig();
    slow.ready();
    await slow.tick()();
    slow.clock.advance(31 * MIN);
    await slow.tick({ store: slow.open() })();
    expect(slow.calls.length).toBe(2);
    slow.clock.advance(31 * MIN);
    await slow.tick({ store: slow.open() })();
    expect(slow.calls.length).toBe(2);
  });

  test("a newer release waits for the whole fleet; the older one never launches", async () => {
    const r = rig();
    r.card("MOX-1", `Release ${V}`, 100);
    r.card("MOX-2", "Release 0.8.25", 200);
    r.installed(V);
    r.installed("0.8.25", ["w1"]);
    await r.tick({ hq: "0.8.25" })();
    expect(r.calls.length).toBe(0);
    r.installed("0.8.25", ["w2"]);
    await r.tick({ hq: "0.8.25" })();
    expect(r.calls.map((c) => c[2])).toEqual(["0.8.25"]);
  });

  test("with both releases installed only the newest launches, in either card order", async () => {
    const a: [string, string, number] = ["MOX-1", "0.8.24", 100];
    const b: [string, string, number] = ["MOX-2", "0.8.25", 200];
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const r = rig();
      for (const [id, v, at] of order) r.card(id, `Release ${v}`, at);
      r.installed(V);
      r.installed("0.8.25");
      await r.tick({ hq: "0.8.25" })();
      expect(r.calls.map((c) => c[2])).toEqual(["0.8.25"]);
    }
  });

  test("no merged Release card is needed: the version is the one HQ runs", async () => {
    const r = rig();
    r.installed(V);
    r.card("MOX-1", `Release ${V}`, null);
    r.card("MOX-2", `Release notes ${V}`);
    await r.tick()();
    expect(r.calls.map((c) => c.slice(0, 3))).toEqual([["matrix", "run", V]]);
    expect(r.ev("tick.matrix-attempt").map((d) => d.version)).toEqual([V]);
  });

  test("two overlapping passes make one attempt and one launch", async () => {
    const r = rig();
    r.ready();
    await Promise.all([r.tick()(), r.tick({ store: r.open() })()]);
    expect(r.attempts().length).toBe(1);
    expect(r.calls.length).toBe(1);
  });

  test("the reservation holds the write lock from its read to its append", () => {
    const r = rig();
    r.ready();
    const peer = Store.open(join(r.home, ".devd", "devd.db"), r.clock, { busyTimeoutMs: 0 });
    if (!peer.ok) throw new Error("store");
    let peerError = "";
    const got = r.store.reserveMatrixAttempt(V, "a1", 30 * MIN, () => {
      try {
        peer.value.reserveMatrixAttempt(V, "a2", 30 * MIN);
      } catch (e) {
        peerError = String(e);
      }
    });
    expect(got).toBe(true);
    expect(peerError).toContain("locked");
    expect(peer.value.reserveMatrixAttempt(V, "a2", 30 * MIN)).toBe(false);
    expect(r.attempts()).toEqual(["a1"]);
  });

  test("a pass whose state went stale before it reserves launches nothing", async () => {
    // The store changes between the rule's checks and its reservation.
    const stale = (r: ReturnType<typeof rig>, change: () => void) => {
      const proxy = new Proxy(r.store, {
        get(target, key) {
          if (key !== "reserveMatrixAttempt") {
            const v = Reflect.get(target, key);
            return typeof v === "function" ? v.bind(target) : v;
          }
          return (...args: Parameters<Store["reserveMatrixAttempt"]>) => {
            change();
            return target.reserveMatrixAttempt(...args);
          };
        },
      });
      return r.tick({ store: proxy });
    };
    const won = rig();
    won.ready();
    won.store.appendEvent("tick.matrix-attempt", { version: V, attempt: "a1" });
    await stale(won, () => won.run("a1"))();
    expect(won.calls.length).toBe(0);

    const lost = rig();
    lost.ready();
    lost.store.appendEvent("tick.matrix-attempt", { version: V, attempt: "a1" });
    lost.run("a1", { failed: 1 });
    await stale(lost, () => {
      lost.store.appendEvent("tick.matrix-attempt", { version: V, attempt: "a2" });
      lost.run("a2", { failed: 1 });
    })();
    expect(lost.calls.length).toBe(0);
  });
});

describe("the tick.matrix config key", () => {
  const load = (tick: Record<string, unknown>) => configAt(tempDir(), tick);
  test("accepts true and false and is false when absent", () => {
    const t = load({ release_project: "p", matrix: true });
    const f = load({ release_project: "p", matrix: false });
    const a = load({ release_project: "p" });
    expect([t.ok, f.ok, a.ok]).toEqual([true, true, true]);
    if (!t.ok || !f.ok || !a.ok) throw new Error("refused");
    expect(t.value.tick?.matrix).toBe(true);
    expect(f.value.tick?.matrix).toBe(false);
    expect(configModule.tickMatrix?.(a.value)).toBe(false);
    expect(configModule.tickMatrix?.(t.value)).toBe(true);
  });

  test("refuses another type and names the key", () => {
    const res = load({ release_project: "p", matrix: "yes" });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("matrix");
  });
});
