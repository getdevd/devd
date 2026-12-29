import { describe, expect, test } from "bun:test";
import type { ProviderConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { MachinePowerRow, SessionRow } from "../../../src/core/store.ts";
import { machineUsable, placeEngineer, reachableMachines } from "../../../src/sessions/place.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const two = {
  a: { slots: 2, ssh, repos: { p1: ["/c1", "/c2"] } },
  b: { slots: 2, ssh, repos: { p1: ["/d1", "/d2"] } },
};
const all = new Set(["a", "b"]);

function row(machine: string, cwd: string, name = `eng:${cwd}`): SessionRow {
  return {
    session_id: name,
    name,
    role: "engineer",
    card_id: name,
    project: "p1",
    machine,
    runtime: "r",
    handle: "h",
    cwd,
    status: "running",
    state: "running",
    substate: "active",
    seq: 1,
    started_at: 1,
    resumed_at: null,
    final_usage_at: null,
    exit_reason: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    blocks_in_row: 0,
    idle_since: null,
    auto_resumes: 0,
    nudges_in_attempt: 0,
    stopping_since: null,
    unreachable_error: null,
    power_state: null,
    last_activity_at: null,
    liveness: null,
    unreachable_since: null,
    unreachable_from: null,
  };
}
const place = (
  machines: Parameters<typeof placeEngineer>[0]["machines"],
  running: SessionRow[],
  reachable: ReadonlySet<string> = all,
) => placeEngineer({ machines, project: "p1", running, reachable });
const onA = (n: string) => row("a", `/c${n}/.devd/worktrees/MOX-${n}`);
const onB = (n: string) => row("b", `/d${n}/.devd/worktrees/MOX-${n}`);

describe("placeEngineer", () => {
  test("the machine that holds the card's worktrees wins with one free slot; full, it yields", () => {
    const home = new Set(["a"]);
    const at = (running: SessionRow[], h?: ReadonlySet<string>) =>
      placeEngineer({
        machines: two,
        project: "p1",
        running,
        reachable: all,
        ...(h ? { home: h } : {}),
      });
    expect(at([onA("1")], home)).toEqual({ ok: true, value: { machine: "a", repoPath: "/c2" } });
    expect(at([onA("1")])).toEqual({ ok: true, value: { machine: "b", repoPath: "/d1" } });
    expect(at([onA("1"), onA("2")], home)).toEqual({
      ok: true,
      value: { machine: "b", repoPath: "/d1" },
    });
  });
  test("a machine with one free slot left yields to an empty one", () => {
    expect(place(two, [])).toEqual({ ok: true, value: { machine: "a", repoPath: "/c1" } });
    expect(place(two, [onA("1")])).toEqual({ ok: true, value: { machine: "b", repoPath: "/d1" } });
    expect(place(two, [onA("1"), onA("2")])).toEqual({
      ok: true,
      value: { machine: "b", repoPath: "/d1" },
    });
    expect(place(two, [onA("1"), onA("2"), onB("1"), onB("2")])).toEqual({
      ok: false,
      error:
        "no machine has a free slot for p1 [a: full (eng:/c1/.devd/worktrees/MOX-1, eng:/c2/.devd/worktrees/MOX-2); b: full (eng:/d1/.devd/worktrees/MOX-1, eng:/d2/.devd/worktrees/MOX-2)]",
    });
  });
  test("a machine's slots limit it even when a clone is free", () => {
    const few = { a: { slots: 1, ssh, repos: { p1: ["/c1", "/c2"] } } };
    expect(place(few, [onA("1")])).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 [a: full (eng:/c1/.devd/worktrees/MOX-1)]",
    });
  });
  test("a machine with no Engineer comes before one that runs an Engineer, whatever its slots", () => {
    expect(place(two, [onB("1")])).toEqual({ ok: true, value: { machine: "a", repoPath: "/c1" } });
    const wide = {
      a: two.a,
      b: { slots: 3, ssh, repos: { p1: ["/d1", "/d2", "/d3"] } },
    };
    expect(place(wide, [onB("1")])).toEqual({ ok: true, value: { machine: "a", repoPath: "/c1" } });
  });
  test("a busy clone is skipped", () => {
    const one = { a: { slots: 2, ssh, repos: { p1: ["/c1"] } }, b: two.b };
    expect(place(one, [onA("1")])).toEqual({ ok: true, value: { machine: "b", repoPath: "/d1" } });
    expect(place(one, [row("a", "/c1")])).toEqual({
      ok: true,
      value: { machine: "b", repoPath: "/d1" },
    });
    expect(place(one, [row("a", "/z9/.devd/worktrees/MOX-1")])).toEqual({
      ok: true,
      value: { machine: "b", repoPath: "/d1" },
    });
    expect(place({ a: one.a }, [row("a", "/z9/.devd/worktrees/MOX-1")])).toEqual({
      ok: true,
      value: { machine: "a", repoPath: "/c1" },
    });
  });
  test("a machine that does not answer is skipped", () => {
    expect(place(two, [], new Set(["b"]))).toEqual({
      ok: true,
      value: { machine: "b", repoPath: "/d1" },
    });
    expect(place(two, [], new Set())).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 (not reachable: a, b)",
    });
  });
  test("the refusal names what holds the slots", () => {
    const p = (n: string, m: string) => row(m, `/x/${n}`, `eng:P-${n}`);
    const ab = { a: { slots: 1, ssh, repos: { p1: ["/c1"] } }, b: { slots: 2 } };
    expect(place(ab, [p("1", "a"), p("2", "b"), p("3", "b")])).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 [a: full (eng:P-1); b: full (eng:P-2, eng:P-3)]",
    });
    expect(place(ab, [p("2", "b")], new Set(["b"]))).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 (not reachable: a) [b: no configured clone]",
    });
    expect(place(ab, [p("1", "a"), p("2", "b"), p("3", "b")], new Set(["b"]))).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 (not reachable: a) [b: full (eng:P-2, eng:P-3)]",
    });
    const off = { ...ab, c: { slots: 1, ssh, engineers: false } };
    expect(place(off, [p("1", "a"), p("2", "b"), p("3", "b")], new Set(["a", "b", "c"]))).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 [a: full (eng:P-1); b: full (eng:P-2, eng:P-3)]",
    });
  });
  test("an unreachable machine that takes no Engineers is not named", () => {
    const m = { a: { slots: 1, ssh, engineers: false }, b: { slots: 1, ssh } };
    expect(place(m, [row("b", "/x/1", "eng:P-2")], new Set(["b"]))).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 [b: full (eng:P-2)]",
    });
  });
  test("a single listed clone: the next slot gets a clone that devd makes", () => {
    const one = { a: { slots: 2, ssh, repos: { p1: ["/c1"] } } };
    expect(place(one, [row("a", "/c1/.devd/worktrees/MOX-1", "eng:P-1")])).toEqual({
      ok: true,
      value: { machine: "a", repoPath: "/home/u/devd-repos/slot-1/p1" },
    });
  });
  test("without machines, hq runs four", () => {
    const rows = ["1", "2", "3", "4"].map((n) => row("hq", `/r/.devd/worktrees/${n}`, `eng:${n}`));
    expect(place(undefined, rows)).toEqual({
      ok: false,
      error: "4 Engineer sessions already run on hq (eng:1, eng:2, eng:3, eng:4); the limit is 4",
    });
    expect(place(undefined, rows.slice(0, 3))).toEqual({
      ok: true,
      value: { machine: "hq", repoPath: null },
    });
  });
  test("hq in the list honours its slots", () => {
    const hq = { hq: { slots: 1, engineers: true } };
    expect(place(hq, [row("hq", "/r/.devd/worktrees/1")], new Set(["hq"]))).toEqual({
      ok: false,
      error: "no machine has a free slot for p1 [hq: full (eng:/r/.devd/worktrees/1)]",
    });
    expect(place(hq, [], new Set(["hq"]))).toEqual({
      ok: true,
      value: { machine: "hq", repoPath: null },
    });
  });
});

describe("machineUsable", () => {
  const machines = { hq: { slots: 1 }, a: { slots: 1, ssh } };
  const V = ["devd", "--version"];
  test("a worker that prints HQ's version is usable", async () => {
    const t = fakeTransport([{ machine: "a", argv: V, result: ran(0, "9.9.9\n") }]);
    expect(await machineUsable(t, machines, "a", "9.9.9")).toBe(true);
  });
  test("a worker on another devd version is not usable", async () => {
    const t = fakeTransport([{ machine: "a", argv: V, result: ran(0, "9.9.8\n") }]);
    expect(await machineUsable(t, machines, "a", "9.9.9")).toBe(false);
  });
  test("a worker that does not answer is not usable", async () => {
    const t = fakeTransport([
      { machine: "a", argv: V, result: err({ kind: "unreachable", detail: "x" }) },
    ]);
    expect(await machineUsable(t, machines, "a", "9.9.9")).toBe(false);
  });
  test("HQ and a machine outside the config are not workers, and nothing is probed", async () => {
    const t = fakeTransport([]);
    expect(await machineUsable(t, machines, "hq", "9.9.9")).toBe(false);
    expect(await machineUsable(t, machines, "z", "9.9.9")).toBe(false);
    expect(await machineUsable(t, undefined, "a", "9.9.9")).toBe(false);
    expect(t.calls).toEqual([]);
  });
});

describe("reachableMachines", () => {
  const machines = {
    hq: { slots: 1 },
    a: { slots: 1, ssh },
    b: { slots: 1, ssh },
    c: { slots: 1, ssh },
    d: { slots: 1, ssh },
  };
  const V = ["devd", "--version"];
  test("only a worker that prints HQ's version is reachable; another version is stale", async () => {
    const t = fakeTransport([
      { machine: "a", argv: V, result: ran(0, "9.9.9\n") },
      { machine: "b", argv: V, result: ran(0, "0.0.1") },
      { machine: "c", argv: V, result: ran(1) },
      { machine: "d", argv: V, result: err({ kind: "unreachable", detail: "x" }) },
    ]);
    const probed = await reachableMachines(t, machines, "9.9.9");
    expect(probed.stale).toBeInstanceOf(Map);
    expect([...probed.reachable].sort()).toEqual(["a", "hq"]);
    expect([...probed.stale]).toEqual([["b", "0.0.1"]]);
    expect(t.calls).toEqual(
      ["a", "b", "c", "d"].map((machine) => ({
        machine,
        argv: V,
        // hygiene-allow real-deadline: the fake records this limit; nothing waits on it.
        opts: { timeoutMs: 5000 },
      })),
    );
  });
  test("a version with a suffix is stale", async () => {
    const t = fakeTransport([{ machine: "a", argv: V, result: ran(0, "9.9.9-rc1\n") }]);
    const probed = await reachableMachines(t, { hq: { slots: 1 }, a: { slots: 1, ssh } }, "9.9.9");
    expect(probed.stale).toBeInstanceOf(Map);
    expect([...probed.reachable]).toEqual(["hq"]);
    expect([...probed.stale]).toEqual([["a", "9.9.9-rc1"]]);
  });
  test("empty output, a timeout and a rejected call leave the machine out of both", async () => {
    const t = fakeTransport([
      { machine: "a", argv: V, result: ran(0, "\n") },
      // hygiene-allow real-deadline: an expected value, not a wait.
      { machine: "b", argv: V, result: err({ kind: "timeout", timeoutMs: 5000 }) },
    ]);
    const two = { hq: { slots: 1 }, a: { slots: 1, ssh }, b: { slots: 1, ssh } };
    const probed = await reachableMachines(t, two, "9.9.9");
    expect(probed.stale).toBeInstanceOf(Map);
    expect([...probed.reachable]).toEqual(["hq"]);
    expect(probed.stale.size).toBe(0);
    const throwing = {
      exec: async (m: string) => {
        if (m === "b") throw new Error("boom");
        return ran(0, "9.9.9");
      },
    };
    const again = await reachableMachines(throwing, two, "9.9.9");
    expect([...again.reachable].sort()).toEqual(["a", "hq"]);
  });
});

describe("placeEngineerStarting", () => {
  const prov: ProviderConfig = {
    kind: "gce",
    project: "x",
    zone: "z",
    instance: "i",
    account: "a",
  };
  type Machines = NonNullable<Parameters<typeof placeEngineer>[0]["machines"]>;
  const mk = (extra: { repos?: Record<string, string[]> } = {}): Machines => ({
    a: { slots: 1, ssh, repos: { p1: ["/r/a"] } },
    b: { slots: 1, ssh, provider: prov, repos: { p1: ["/r/b"] }, ...extra },
  });
  const placeEngineerStarting = async (
    input: Parameters<typeof placeEngineer>[0] & {
      power: (alias: string) => MachinePowerRow | null;
      ensure: (alias: string) => Promise<Result<void, string>>;
    },
  ) => {
    const mod = await import("../../../src/sessions/place.ts");
    expect(typeof mod.placeEngineerStarting).toBe("function");
    return mod.placeEngineerStarting(input);
  };
  const run = (
    machines: Machines,
    running: SessionRow[],
    states: Record<string, "running" | "stopping" | "stopped">,
    reachable: string[],
    ensureResult: Result<void, string> = ok(undefined),
  ) => {
    const calls: string[] = [];
    const input = {
      machines,
      project: "p1",
      running,
      reachable: new Set(reachable),
      power: (a: string): MachinePowerRow | null => {
        const state = states[a];
        return state ? { machine: a, state, changed_at: 0, idle_polls: 0 } : null;
      },
      ensure: async (a: string) => {
        calls.push(a);
        return ensureResult;
      },
    };
    return { calls, res: placeEngineerStarting(input), input };
  };
  const full = [row("a", "/r/a/.devd/worktrees/MOX-1")];

  test("the home machine with one free slot wins over a stopped machine, and no start is made", async () => {
    const m: Machines = { ...mk(), a: { slots: 2, ssh, repos: { p1: ["/r/a", "/r/a2"] } } };
    const at = async (reachable: string[]) => {
      const r = run(m, full, { b: "stopped" }, reachable);
      await r.res;
      r.calls.length = 0;
      const res = await placeEngineerStarting({ ...r.input, home: new Set(["a"]) });
      return { res, calls: r.calls };
    };
    expect(await at(["a"])).toEqual({ res: ok({ machine: "a", repoPath: "/r/a2" }), calls: [] });
    // An unreachable home falls back to the normal order.
    expect(await at([])).toEqual({ res: ok({ machine: "b", repoPath: "/r/b" }), calls: ["b"] });
  });
  test("a reachable machine wins without a start", async () => {
    const r = run(mk(), [], { b: "stopped" }, ["a"]);
    expect(await r.res).toEqual(ok({ machine: "a", repoPath: "/r/a" }));
    expect(r.calls).toEqual([]);
  });
  test("starts the stopped machine when the others are full", async () => {
    const a = run(mk(), full, { b: "stopped" }, ["a"]);
    expect(await a.res).toEqual(ok({ machine: "b", repoPath: "/r/b" }));
    expect(a.calls).toEqual(["b"]);
    const b = run(mk(), full, { b: "stopped" }, ["a"], err("boom"));
    expect(await b.res).toEqual(err("could not start b: boom"));
  });
  test("does not start a machine that cannot take the Engineer", async () => {
    const cases: [Machines, SessionRow[], "running" | "stopping" | "stopped" | null][] = [
      [{ ...mk(), b: { slots: 1, ssh, repos: { p1: ["/r/b"] } } }, full, "stopped"],
      [mk(), full, null],
      [mk(), full, "running"],
      [mk(), full, "stopping"],
      [{ ...mk(), b: { slots: 1, provider: prov } }, full, "stopped"],
      [mk(), [...full, row("b", "/r/b/.devd/worktrees/MOX-2")], "stopped"],
    ];
    for (const [m, running, st] of cases) {
      const r = run(m, running, st ? { b: st } : {}, ["a"]);
      const expected = err(
        "no machine has a free slot for p1 (not reachable: b) [a: full (eng:/r/a/.devd/worktrees/MOX-1)]",
      );
      expect(await r.res).toEqual(expected);
      expect(r.calls).toEqual([]);
    }
  });
  test("a reachable machine recorded stopping is not placed on", async () => {
    const r = run(mk(), full, { b: "stopping" }, ["a", "b"]);
    expect(await r.res).toEqual(
      err(
        "no machine has a free slot for p1 (not reachable: b) [a: full (eng:/r/a/.devd/worktrees/MOX-1)]",
      ),
    );
    expect(r.calls).toEqual([]);
    const free = run(mk(), [], { a: "stopping" }, ["a", "b"]);
    expect(await free.res).toEqual(ok({ machine: "b", repoPath: "/r/b" }));
    expect(free.calls).toEqual([]);
  });
  test("tries only the first stopped machine", async () => {
    const m = { ...mk(), c: { slots: 1, ssh, provider: prov, repos: { p1: ["/r/c"] } } };
    const a = run(m, full, { b: "stopped", c: "stopped" }, ["a"]);
    expect(await a.res).toEqual(ok({ machine: "b", repoPath: "/r/b" }));
    expect(a.calls).toEqual(["b"]);
    const b = run(m, full, { b: "stopped", c: "stopped" }, ["a"], err("x"));
    await b.res;
    expect(b.calls).toEqual(["b"]);
  });
  test("a stopped home machine gets no priority: the first stopped machine is started", async () => {
    const m = { ...mk(), c: { slots: 1, ssh, provider: prov, repos: { p1: ["/r/c"] } } };
    const r = run(m, full, { b: "stopped", c: "stopped" }, ["a"]);
    await r.res;
    r.calls.length = 0;
    const res = await placeEngineerStarting({ ...r.input, home: new Set(["c"]) });
    expect(res).toEqual(ok({ machine: "b", repoPath: "/r/b" }));
    expect(r.calls).toEqual(["b"]);
  });
});

describe("placement ranks a machine with an Engineer by free slots", () => {
  const prov: ProviderConfig = {
    kind: "gce",
    project: "x",
    zone: "z",
    instance: "i",
    account: "a",
  };
  type Machines = NonNullable<Parameters<typeof placeEngineer>[0]["machines"]>;
  const m = (slots: number, repos: string[], provider = true) => ({
    slots,
    ssh,
    repos: { p1: repos },
    ...(provider ? { provider: prov } : {}),
  });
  const eng = (alias: string, clone: string, n = "1") =>
    row(alias, `${clone}/.devd/worktrees/MOX-${alias}${n}`);
  const run = async (
    machines: Machines,
    running: SessionRow[],
    reachable: string[],
    states: Record<string, "stopped" | "running"> = {},
    ensureResult: Result<void, string> = ok(undefined),
  ) => {
    const calls: string[] = [];
    const mod = await import("../../../src/sessions/place.ts");
    const res = await mod.placeEngineerStarting({
      machines,
      project: "p1",
      running,
      reachable: new Set(reachable),
      power: (a): MachinePowerRow | null =>
        states[a] ? { machine: a, state: states[a], changed_at: 0, idle_polls: 0 } : null,
      ensure: async (a) => {
        calls.push(a);
        return ensureResult;
      },
    });
    return { res, calls };
  };
  const stopped: Record<string, "stopped" | "running"> = { w2: "stopped" };

  test("a: one free slot on running w1, w2 stopped: w1 is picked and w2 is not started", async () => {
    const r = await run(
      { w1: m(2, ["/a", "/b"]), w2: m(2, ["/c"]) },
      [eng("w1", "/a")],
      ["w1"],
      stopped,
    );
    expect(r.res).toEqual(ok({ machine: "w1", repoPath: "/b" }));
    expect(r.calls).toEqual([]);
  });
  test("a2: every running machine full: the stopped w2 is started and placement waits for it", async () => {
    const calls: string[] = [];
    let ready: (v: Result<void, string>) => void = () => {};
    const mod = await import("../../../src/sessions/place.ts");
    let settled = false;
    const pending = mod
      .placeEngineerStarting({
        machines: { w1: m(1, ["/a"]), w2: m(2, ["/c"]) },
        project: "p1",
        running: [eng("w1", "/a")],
        reachable: new Set(["w1"]),
        power: (a): MachinePowerRow | null =>
          a === "w2" ? { machine: a, state: "stopped", changed_at: 0, idle_polls: 0 } : null,
        ensure: (a) => {
          calls.push(a);
          return new Promise((resolve) => {
            ready = resolve;
          });
        },
      })
      .then((r) => {
        settled = true;
        return r;
      });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(calls).toEqual(["w2"]);
    expect(settled).toBe(false);
    ready(ok(undefined));
    expect(await pending).toEqual(ok({ machine: "w2", repoPath: "/c" }));
  });
  test("b: two free slots keep the Engineer on w1", async () => {
    const r = await run(
      { w1: m(3, ["/a", "/b", "/e"]), w2: m(2, ["/c"]) },
      [eng("w1", "/a")],
      ["w1"],
      stopped,
    );
    expect(r.res).toEqual(ok({ machine: "w1", repoPath: "/b" }));
    expect(r.calls).toEqual([]);
  });
  test("c: a running empty machine beats a thin one", async () => {
    const r = await run(
      { w1: m(2, ["/a", "/b"]), w2: m(2, ["/c"]) },
      [eng("w1", "/a")],
      ["w1", "w2"],
    );
    expect(r.res).toEqual(ok({ machine: "w2", repoPath: "/c" }));
  });
  test("d: a lone thin machine still takes a second Engineer", async () => {
    const r = await run({ w1: m(2, ["/a", "/b"]) }, [eng("w1", "/a")], ["w1"]);
    expect(r.res).toEqual(ok({ machine: "w1", repoPath: "/b" }));
    expect(r.calls).toEqual([]);
  });
  test("e: a failed start refuses and does not fall back", async () => {
    const r = await run(
      { w1: m(1, ["/a"]), w2: m(2, ["/c"]) },
      [eng("w1", "/a")],
      ["w1"],
      stopped,
      err("boom"),
    );
    expect(r.res).toEqual(err("could not start w2: boom"));
    expect(r.calls).toEqual(["w2"]);
  });
  test("f: free slots are independent of clone count", async () => {
    const r = await run(
      { w1: m(3, ["/a", "/b"]), w2: m(2, ["/c"]) },
      [eng("w1", "/a")],
      ["w1"],
      stopped,
    );
    expect(r.res).toEqual(ok({ machine: "w1", repoPath: "/b" }));
    expect(r.calls).toEqual([]);
  });
  test("g: a one-slot machine with an Engineer is never a candidate", async () => {
    const r = await run(
      { w1: m(1, ["/a", "/b"]), w2: m(2, ["/c"]) },
      [eng("w1", "/a")],
      ["w1"],
      stopped,
    );
    expect(r.res).toEqual(ok({ machine: "w2", repoPath: "/c" }));
    expect(r.calls).toEqual(["w2"]);
  });
  test("h: the locked step picks the just-started machine over a thin one", () => {
    const res = placeEngineer({
      machines: { w1: m(2, ["/a", "/b"]), w2: m(2, ["/c"]) },
      project: "p1",
      running: [eng("w1", "/a")],
      reachable: new Set(["w1", "w2"]),
    });
    expect(res).toEqual(ok({ machine: "w2", repoPath: "/c" }));
  });
  test("j: a stopped machine that cannot take the Engineer is not started", async () => {
    const thin = [eng("w1", "/a")];
    const noClone = await run(
      { w1: m(2, ["/a", "/b"]), w2: { slots: 2, ssh, repos: {}, provider: prov } },
      thin,
      ["w1"],
      stopped,
    );
    expect(noClone.res).toEqual(ok({ machine: "w1", repoPath: "/b" }));
    expect(noClone.calls).toEqual([]);
    const fullSlots = await run(
      { w1: m(2, ["/a", "/b"]), w2: m(1, ["/c"]) },
      [...thin, eng("w2", "/c")],
      ["w1"],
      stopped,
    );
    expect(fullSlots.res).toEqual(ok({ machine: "w1", repoPath: "/b" }));
    expect(fullSlots.calls).toEqual([]);
  });
  test("a stopped machine that holds an Engineer is started only when running machines are full", async () => {
    const w1 = m(1, ["/a", "/b"]);
    const w2 = m(2, ["/c", "/d"]);
    const r = await run({ w1, w2 }, [eng("w1", "/a"), eng("w2", "/c")], ["w1"], stopped);
    expect(r.res).toEqual(ok({ machine: "w2", repoPath: "/d" }));
    expect(r.calls).toEqual(["w2"]);
  });
  test("i: of two machines with Engineers, the one with fewer wins in either order", () => {
    const wa = m(2, ["/a", "/b"]);
    const wb = m(3, ["/c", "/d", "/e"]);
    const running = [eng("wa", "/a"), eng("wb", "/c"), eng("wb", "/d", "2")];
    const reachable = new Set(["wa", "wb"]);
    for (const machines of [
      { wa, wb },
      { wb, wa },
    ]) {
      expect(placeEngineer({ machines, project: "p1", running, reachable })).toEqual(
        ok({ machine: "wa", repoPath: "/b" }),
      );
    }
  });
  test("k: the machine with fewer Engineers wins in both orders, with and without starting", async () => {
    const w1 = m(3, ["/a", "/b", "/e"]);
    const w2 = m(2, ["/c"]);
    for (const machines of [
      { w1, w2 },
      { w2, w1 },
    ]) {
      const running = [eng("w1", "/a")];
      expect(
        placeEngineer({ machines, project: "p1", running, reachable: new Set(["w1", "w2"]) }),
      ).toEqual(ok({ machine: "w2", repoPath: "/c" }));
      const r = await run(machines, running, ["w1", "w2"]);
      expect(r.res).toEqual(ok({ machine: "w2", repoPath: "/c" }));
      expect(r.calls).toEqual([]);
    }
  });
});

describe("placeEngineer with excludeHq", () => {
  const w1 = { slots: 1, ssh, repos: { p1: ["/w1/p1"] } };

  test("hq listed first and free: the Engineer goes to w1, not hq", () => {
    const machines = { hq: { slots: 1, engineers: true }, w1 };
    const reachable = new Set(["hq", "w1"]);
    const base = { machines, project: "p1", running: [], reachable };
    expect(placeEngineer(base)).toEqual(ok({ machine: "hq", repoPath: null }));
    expect(placeEngineer({ ...base, excludeHq: true })).toEqual(
      ok({ machine: "w1", repoPath: "/w1/p1" }),
    );
  });

  test("only hq free, no machines listed, or w1 not reachable: nothing is placed", () => {
    const place = (machines: Parameters<typeof placeEngineer>[0]["machines"], up: string[]) =>
      placeEngineer({
        machines,
        project: "p1",
        running: [],
        reachable: new Set(up),
        excludeHq: true,
      }).ok;
    expect(place({ hq: { slots: 1 }, w1 }, ["hq"])).toBe(false);
    expect(place({ hq: { slots: 1 } }, ["hq"])).toBe(false);
    expect(place(undefined, [])).toBe(false);
  });
});

describe("placeEngineer with maxEngineers", () => {
  const capped = (maxEngineers: number | undefined, running: SessionRow[]) =>
    placeEngineer({ machines: two, project: "p1", running, reachable: all, maxEngineers });
  const other = (role: SessionRow["role"], n: number): SessionRow => ({
    ...row("a", `/x${n}`, `${role}:${n}`),
    role,
  });

  test("at the cap over two machines no machine is offered, though one has a free slot", () => {
    const res = capped(3, [onA("1"), onA("2"), onB("1")]);
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error).toContain("engineer cap 3 reached");
  });

  test("below the cap a machine is offered", () => {
    expect(capped(3, [onA("1"), onB("1")]).ok).toBe(true);
  });

  test("over the cap no machine is offered", () => {
    expect(capped(2, [onA("1"), onA("2"), onB("1")]).ok).toBe(false);
  });

  test("gone rows and rows of other roles do not count", () => {
    const gone: SessionRow = { ...onB("1"), status: "gone" };
    expect(
      capped(3, [onA("1"), onB("2"), other("tl", 1), other("em", 2), other("groomer", 3)]).ok,
    ).toBe(true);
    expect(capped(3, [onA("1"), onA("2"), gone, other("tl", 1)]).ok).toBe(true);
  });

  test("without the cap the count does not matter", () => {
    expect(capped(undefined, [onA("1"), onA("2"), onB("1")]).ok).toBe(true);
  });
});
