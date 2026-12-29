import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passSpec, specPass } from "../../helpers/spec-pass.ts";
import {
  type Block,
  CONFIG,
  conn,
  expectResume,
  gone,
  KEY,
  NOW,
  raiser,
  STATES,
  world,
} from "../../helpers/tick-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("devd tick, unreachable sessions", () => {
  test("three ticks in a row flag on the first run's key, with one flag event", async () => {
    const w = world();
    const id = w.seed({ card: "A-1", machine: "hq", status: "running", statusFails: true });
    const runs = () => w.kind("tick.run");
    await w.tick();
    await w.tick();
    expect(w.kind("tick.flag")).toHaveLength(0);
    expect(runs().map((r) => r.unreachable)).toEqual([["A-1"], ["A-1"]]);
    await w.tick();
    await w.tick();
    const first = runs()[0]?.id;
    const flags = w.kind("tick.flag");
    // Passes three and four hold the flag; the event is written once.
    expect(flags.map((f) => f.key)).toEqual([`unreachable:${first}`]);
    expect(runs().map((r) => r.flag_keys)).toEqual([
      [],
      [],
      [`unreachable:${first}`],
      [`unreachable:${first}`],
    ]);
    expect(String(flags[0]?.text)).toStartWith("A-1 is unreachable on hq for 3 ticks: ");
    expect(w.real.resumes).toHaveLength(0);
    expect(w.real.stops).toHaveLength(0);
    // A reachable tick ends the streak.
    w.real.statusOf.set(id, ok("running"));
    w.real.activityOf.set(id, ok({ quiet_s: 0, tool_running: false }));
    w.real.idleOf.set(id, ok(null));
    w.real.paneOf.set(id, ok(""));
    w.real.statusFails.clear();
    const reachable = await w.tick(["tick"], {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
    });
    expect(reachable.code).toBe(0);
    w.real.statusOf.set(id, err({ kind: "status-failed", detail: "again" }));
    await w.tick();
    await w.tick();
    expect(w.kind("tick.flag")).toHaveLength(1);
    await w.tick();
    const keys = w.kind("tick.flag").map((f) => f.key);
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
  });
});

describe("devd tick, notice cap", () => {
  const capped = { ...CONFIG, tick: { notices_per_hour: 2, escalate_to: ["owner"] } };
  const blocked = (n: number) => gone(`B-${n}`, { exit: "blocked", block: "other" });
  const cardsOf = () =>
    w0()
      .eventsOf("tick.notice")
      .map((e) => e.card);
  let current = world(capped);
  const w0 = () => current;

  test("the configured cap holds the third flag until the hour has passed", async () => {
    current = world(capped);
    const w = current;
    for (const n of [1, 2, 3]) w.seed(blocked(n));
    expect((await w.tick()).code).toBe(0);
    expect(cardsOf()).toEqual(["B-1", "B-2"]);
    expect(w.eventsOf("tick.notice-cap")).toHaveLength(1);
    w.clock.advance(3_600_000);
    await w.tick();
    expect(cardsOf()).toEqual(["B-1", "B-2", "B-3"]);
  });

  test("a used-up cap does not stop a crash resume, a raise or a slot fill", async () => {
    const tracker = new FakeTracker(STATES);
    tracker.put("R-1", "Todo");
    tracker.put("A-1", "In Progress");
    tracker.put("A-2", "In Progress");
    const config = {
      ...capped,
      tick: { ...capped.tick, auto_spawn: true },
      connections: { c: conn("K") },
      projects: { p: { repo: "/r/o/p", connection: "c" } },
      machines: {
        hq: { slots: 4 },
        w1: {
          slots: 2,
          ssh: { host: "w1.net", user: "dev", key: KEY },
          repos: { p: ["/w1/p"] },
        },
      },
    };
    current = world(config);
    const w = current;
    w.db((store) => addLiveTl(store, ["p"], w.clock.now()));
    w.real.statusOf.set("test-tl-p", ok("running"));
    w.real.panes.set("test-tl-p", "live");
    Object.assign(w.real, { probeLive: async () => ok(true) });
    w.db((s) => {
      for (const card of ["R-1", "A-1", "A-2"]) passSpec(s, card);
    });
    for (const key of ["x", "y"])
      w.db((s) => s.appendEvent("tick.notice", { project: "p", key, level: "owner" }));
    const crashed = w.seed(gone("A-2"));
    w.seed(gone("A-1", { exit: "blocked", block: "cap" }));
    const calls: string[] = [];
    const spawns: (readonly string[])[] = [];
    const r = await w.tick(
      ["tick"],
      {
        raiseCap: raiser(w, 0, calls),
        spawn: async (argv) => {
          spawns.push(argv);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      { tracker: fakeFactory({ c: tracker }).factory, env: { HOME: w.home, K: "key" } },
    );
    expect(w.eventsOf("tick.error")).toEqual([]);
    expect(r.code).toBe(0);
    expect(calls).toEqual(["A-1"]);
    expect(w.real.resumes.map((x) => x.session.sessionId)).toContain(crashed);
    expect(w.real.resumes).toHaveLength(2);
    expect(spawns.map((a) => a.slice(0, 3))).toEqual([["spawn", "engineer", "--card"]]);
    expect(spawns[0]?.[3]).toBe("R-1");
  });
});

describe("devd tick, a block that waits for another card", () => {
  const MESSAGE = "A-2 is Done; go on from where you stopped.";
  const setup = (states: Record<string, string>, reason: string, block: Block = "other") => {
    const tracker = new FakeTracker(STATES);
    tracker.put("A-1", "In Progress");
    for (const [id, state] of Object.entries(states)) tracker.put(id, state);
    const w = world({
      ...CONFIG,
      connections: { c: conn("K") },
      projects: { p: { repo: "/r/o/p", connection: "c" } },
    });
    const id = w.seed(gone("A-1", { exit: "blocked", block, reason }));
    w.db((s) =>
      specPass(s, "A-1", tracker.descriptions.get("A-1") ?? "", tracker.cards.get("A-1")?.title),
    );
    const run = () =>
      w.tick(
        ["tick"],
        {},
        { tracker: fakeFactory({ c: tracker }).factory, env: { HOME: w.home, K: "key" } },
      );
    return { w, id, run };
  };

  test("a Done card in the reason resumes once, with no flag", async () => {
    const { w, id, run } = setup({ "A-2": "Done" }, "waiting for A-2 to land");
    await run();
    expectResume(w.messages(), MESSAGE);
    expect(w.db((s) => s.autoResumesOf(id, "dependency"))).toBe(1);
    expect(w.kind("tick.flag")).toEqual([]);
    // The session is gone again with the same block.
    w.db((s) => s.recordSessionExit(id, "blocked"));
    await run();
    expect(w.real.resumes).toHaveLength(1);
    expect(w.kind("tick.flag")).toEqual([]);
  });

  test("a card not Done, or no card id, is flagged as before", async () => {
    const open = setup({ "A-2": "In Progress" }, "waiting for A-2 to land");
    await open.run();
    expect(open.w.real.resumes).toHaveLength(0);
    expect(open.w.kind("tick.flag").map((e) => e.text)).toEqual([
      "A-1 is blocked: waiting for A-2 to land",
    ]);
    const none = setup({ "A-2": "Done" }, "waiting for the other card");
    await none.run();
    expect(none.w.real.resumes).toHaveLength(0);
    expect(none.w.kind("tick.flag")).toHaveLength(1);
  });

  test("every named card must be Done", async () => {
    const part = setup({ "A-2": "Done", "A-3": "In Progress" }, "waiting for A-2 and A-3");
    await part.run();
    expect(part.w.real.resumes).toHaveLength(0);
    expect(part.w.kind("tick.flag")).toHaveLength(1);
    const both = setup({ "A-2": "Done", "A-3": "Done" }, "waiting for A-2 and A-3");
    await both.run();
    expectResume(both.w.messages(), MESSAGE);
  });

  test("the session's own card is not the card waited on", async () => {
    const { w, run } = setup({}, "A-1 needs a decision");
    await run();
    expect(w.real.resumes).toHaveLength(0);
    expect(w.kind("tick.flag")).toHaveLength(1);
  });
});

test("a worker too old for the scan verb leaves its session running and unflagged; once it answers, it is read", async () => {
  const home = tempDir("old-worker-scan-");
  const ID = "00000000-0000-4000-8000-000000000187";
  try {
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "fixture-model",
        usage: {
          prices: {
            claude: { "fixture-model": { input: 1, cache_read: 1, cache_write: 1, output: 1 } },
          },
        },
        projects: { p: { repo: "/r/fixture/repo" } },
        machines: {
          hq: { slots: 4 },
          vm: { slots: 1, ssh: { host: "fixture.invalid", user: "fake", key: "/fixture-no-key" } },
        },
        tick: { escalate_to: ["owner"] },
      }),
    );
    const clock = new FakeClock(NOW);
    const dbPath = join(home, ".devd", "devd.db");
    const db = <T>(fn: (s: Store) => T): T => {
      const opened = Store.open(dbPath, clock);
      if (!opened.ok) throw Error(opened.error.kind);
      try {
        return fn(opened.value);
      } finally {
        opened.value.close();
      }
    };
    db((s) =>
      insertOpen(s, {
        session_id: ID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "vm",
        runtime: "fake",
        handle: ID,
        cwd: home,
        status: "running",
        started_at: NOW,
      }),
    );
    let old = true;
    const transport = routedTransport((c) => {
      const verb = c.argv[2];
      // The worker's devd predates the scan verb: its real usage refusal.
      if (old && verb === "scan")
        return ran(2, "", "devd worker: unknown command\nusage: devd worker start|status\n");
      const req = JSON.parse(c.opts.stdin ?? "{}");
      const responses: Record<string, object> = {
        status: {
          result: "running",
          session_id: req.session_id,
          name: "eng:A-1",
          handle: ID,
          cwd: home,
        },
        activity: { result: "ok", session_id: req.session_id, quiet_s: 0, tool_running: false },
        idle: { result: "ok", session_id: req.session_id, idle_s: null },
        pane: { result: "ok", text: "" },
      };
      const ids: string[] = Array.isArray(req.session_ids) ? req.session_ids : [];
      responses.scan = {
        result: "ok",
        sessions: ids.map((id) => ({
          session_id: id,
          status: { ...responses.status, session_id: id },
          activity: { ...responses.activity, session_id: id },
          idle: { ...responses.idle, session_id: id },
          pane: responses.pane,
        })),
      };
      if (typeof verb !== "string" || !Object.hasOwn(responses, verb))
        throw Error(`unexpected fake transport verb ${verb}`);
      return ran(0, `${JSON.stringify(responses[verb])}\n`);
    });
    const runner = new FakeSessionRunner(async () => {
      throw Error("unexpected agent command");
    });
    const tells: string[][] = [];
    const deps = {
      clock,
      env: { HOME: home },
      cwd: home,
      out: (_: string) => {},
      err: (_: string) => {},
      which: () => null,
      tracker: () => {
        throw Error("unexpected tracker");
      },
      reviewer: () => {
        throw Error("unexpected reviewer");
      },
      codeHost: () => {
        throw Error("unexpected code host");
      },
      git: () => async () => {
        throw Error("unexpected git");
      },
      runner: runner.factory(),
      verifyResults: storedVerifyResults,
      readStdin: async () => "",
      transport,
      tick: {
        seams: {
          tell: async (args: readonly string[]) => {
            tells.push([...args]);
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          spawn: async () => {
            throw Error("unexpected spawn");
          },
          worker: {
            live: async () => {
              throw Error("unexpected worker live");
            },
            stopUnit: async () => {
              throw Error("unexpected stop");
            },
          },
        },
      },
    };
    async function cli(argv: string[]) {
      let out = "",
        error = "";
      const code = await main(argv, {
        ...deps,
        out: (t) => {
          out += t;
        },
        err: (t) => {
          error += t;
        },
      });
      return { code, out, error };
    }
    const scan = () => cli(["scan", "--tl", "p", "--json"]);
    const tick = () => cli(["tick"]);
    const unreachableFlags = () =>
      db((s) =>
        s.eventsOfKind("tick.flag").filter((e) => String(e.data.key).startsWith("unreachable")),
      );
    const pre = await scan();
    expect(pre.code).toBe(0);
    const row = JSON.parse(pre.out).rows[0];
    expect(row.attention).toBe("not-read");
    expect(row.state).toBe("running");
    // Three ticks: an unreachable row would be stored as unreachable and flagged by the third.
    for (let i = 0; i < 3; i++) expect((await tick()).code).toBe(0);
    expect(transport.calls.filter((c) => c.argv[2] === "scan").length).toBeGreaterThan(1);
    // No status read stands in for the refused scan.
    expect(transport.calls.filter((c) => c.argv[2] === "status")).toEqual([]);
    expect(db((s) => s.getSession(ID)?.status)).toBe("running");
    expect(db((s) => s.eventsOfKind("session.unreachable"))).toHaveLength(0);
    expect(unreachableFlags()).toHaveLength(0);
    old = false;
    const after = await scan();
    expect(after.code).toBe(0);
    expect(JSON.parse(after.out).rows[0].attention).toBe("ok");
    expect((await tick()).code).toBe(0);
    expect(db((s) => s.getSession(ID)?.status)).toBe("running");
    expect(tells).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("real scan re-reads a recovered worker and tick clears unreachable once", async () => {
  const home = tempDir("mou1869-scan-");
  const ID = "00000000-0000-4000-8000-000000000186";
  try {
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "fixture-model",
        usage: {
          prices: {
            claude: { "fixture-model": { input: 1, cache_read: 1, cache_write: 1, output: 1 } },
          },
        },
        projects: { p: { repo: "/r/fixture/repo" } },
        machines: {
          hq: { slots: 4 },
          vm: { slots: 1, ssh: { host: "fixture.invalid", user: "fake", key: "/fixture-no-key" } },
        },
        tick: { escalate_to: ["owner"] },
      }),
    );
    const clock = new FakeClock(NOW);
    const dbPath = join(home, ".devd", "devd.db");
    const db = <T>(fn: (s: Store) => T): T => {
      const opened = Store.open(dbPath, clock);
      if (!opened.ok) throw Error(opened.error.kind);
      try {
        return fn(opened.value);
      } finally {
        opened.value.close();
      }
    };
    db((s) =>
      insertOpen(s, {
        session_id: ID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "vm",
        runtime: "fake",
        handle: ID,
        cwd: home,
        status: "running",
        started_at: NOW,
      }),
    );
    let healthy = true;
    const transport = routedTransport((c) => {
      if (!healthy) return err({ kind: "unreachable", detail: "fixture no route" });
      const verb = c.argv[2];
      const req = JSON.parse(c.opts.stdin ?? "{}");
      const responses: Record<string, object> = {
        status: {
          result: "running",
          session_id: req.session_id,
          name: "eng:A-1",
          handle: ID,
          cwd: home,
        },
        activity: { result: "ok", session_id: req.session_id, quiet_s: 0, tool_running: false },
        idle: { result: "ok", session_id: req.session_id, idle_s: null },
        pane: { result: "ok", text: "" },
      };
      const ids: string[] = Array.isArray(req.session_ids) ? req.session_ids : [];
      responses.scan = {
        result: "ok",
        sessions: ids.map((id) => ({
          session_id: id,
          status: { ...responses.status, session_id: id },
          activity: { ...responses.activity, session_id: id },
          idle: { ...responses.idle, session_id: id },
          pane: responses.pane,
        })),
      };
      if (typeof verb !== "string" || !Object.hasOwn(responses, verb))
        throw Error(`unexpected fake transport verb ${verb}`);
      return ran(0, `${JSON.stringify(responses[verb])}\n`);
    });
    const runner = new FakeSessionRunner(async () => {
      throw Error("unexpected agent command");
    });
    const tells: string[][] = [];
    const deps = {
      clock,
      env: { HOME: home },
      cwd: home,
      out: (_: string) => {},
      err: (_: string) => {},
      which: () => null,
      tracker: () => {
        throw Error("unexpected tracker");
      },
      reviewer: () => {
        throw Error("unexpected reviewer");
      },
      codeHost: () => {
        throw Error("unexpected code host");
      },
      git: () => async () => {
        throw Error("unexpected git");
      },
      runner: runner.factory(),
      verifyResults: storedVerifyResults,
      readStdin: async () => "",
      transport,
      tick: {
        seams: {
          tell: async (args: readonly string[]) => {
            tells.push([...args]);
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          spawn: async () => {
            throw Error("unexpected spawn");
          },
          worker: {
            live: async () => {
              throw Error("unexpected worker live");
            },
            stopUnit: async () => {
              throw Error("unexpected stop");
            },
          },
        },
      },
    };
    async function cli(argv: string[]) {
      let out = "",
        error = "";
      const code = await main(argv, {
        ...deps,
        out: (t) => {
          out += t;
        },
        err: (t) => {
          error += t;
        },
      });
      return { code, out, error };
    }
    const scan = () => cli(["scan", "--tl", "p", "--json"]);
    const tick = () => cli(["tick"]);
    const pre = await scan();
    if (pre.code !== 0) throw Error(`scan failed: ${pre.error}`);
    expect(pre.code).toBe(0);
    expect(JSON.parse(pre.out).rows[0].attention).toBe("ok");
    expect(transport.calls.some((c) => c.argv[2] === "scan")).toBe(true);
    healthy = false;
    const failed = await scan();
    expect(failed.code).toBe(0);
    expect(JSON.parse(failed.out).rows[0].attention).toBe("unreachable");
    expect(db((s) => s.getSession(ID)?.status)).toBe("running");
    transport.calls.length = 0;
    const first = await tick();
    expect(first.code).toBe(0);
    expect(transport.calls.some((c) => c.argv[2] === "scan")).toBe(true);
    expect(db((s) => s.getSession(ID)?.status)).toBe("unreachable");
    expect(db((s) => s.eventsOfKind("session.unreachable").length)).toBe(1);
    const flagsBefore = db((s) =>
      s
        .eventsOfKind("tick.flag")
        .filter((e) => String(e.data.key).startsWith("unreachable-episode:")),
    );
    expect(flagsBefore).toHaveLength(1);
    healthy = true;
    transport.calls.length = 0;
    const after = await scan();
    expect(after.code).toBe(0);
    expect(JSON.parse(after.out).rows).toHaveLength(1);
    expect(JSON.parse(after.out).rows[0]).toMatchObject({ state: "unreachable", attention: "ok" });
    expect(transport.calls.filter((c) => c.argv[2] === "scan")).toHaveLength(1);
    expect(db((s) => s.getSession(ID)?.status)).toBe("unreachable");
    transport.calls.length = 0;
    const sessions = await cli(["sessions", "--json"]);
    if (sessions.code !== 0) throw Error(`sessions failed: ${sessions.error}`);
    expect(db((s) => s.getSession(ID)?.status)).toBe("unreachable");
    expect(transport.calls.filter((c) => c.argv[2] === "status")).toHaveLength(0);
    transport.calls.length = 0;
    const again = await tick();
    expect(again.code).toBe(0);
    expect(transport.calls.filter((c) => c.argv[2] === "scan")).toHaveLength(1);
    expect(db((s) => s.getSession(ID)?.status)).toBe("running");
    expect(db((s) => s.eventsOfKind("session.reachable").length)).toBe(1);
    expect((await tick()).code).toBe(0);
    expect(db((s) => s.eventsOfKind("session.reachable").length)).toBe(1);
    expect(
      db((s) =>
        s
          .eventsOfKind("tick.flag")
          .filter((e) => String(e.data.key).startsWith("unreachable-episode:")),
      ),
    ).toHaveLength(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
