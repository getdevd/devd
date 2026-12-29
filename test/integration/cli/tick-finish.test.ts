import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import {
  argvOf,
  conn,
  failing,
  NOW,
  ONE,
  ok0,
  quiet,
  refusal,
  STATES,
  spawnAct,
  stopAct,
  uuid,
  WORKERS,
  world,
} from "../../helpers/tick-finish-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the scheduler gives an idle verifier's slot to another card and keeps its landing paused", async () => {
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
    }),
  );
  const w = world({
    ...ONE,
    maxEngineers: 1,
    projects: { p: { repo, connection: "c" } },
    machines: { ...WORKERS, w1: { ...WORKERS.w1, slots: 1, repos: { p: [repo] } } },
  });
  const commit = "a".repeat(40);
  w.fake.put("A-1", "Done");
  w.fake.descriptions.set(
    "A-1",
    "## Acceptance criteria\n\nC1 | kind: e2e | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Check the landing.",
  );
  w.db((s) => {
    s.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "landed",
      description:
        "## Acceptance criteria\n\nC1 | kind: e2e | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Check the landing.",
      saved_at: NOW,
    });
    s.recordMerge({ card_id: CardId.parse("A-1"), repo, merge_time: NOW, card_class: "1-3" });
    s.recordLandingEvent(CardId.parse("A-1"), "c", commit, { repo, project: "p" });
    s.recordWorktree({
      card_id: "A-1",
      machine: "w1",
      path: repo,
      branch: "landing",
      created_at: NOW,
      retained: true,
    });
  });
  w.answer((card) => {
    const verifier = w.spawns.at(-1)?.argv.includes("--verifier") === true;
    const sid = uuid();
    w.db((s) =>
      s.insertSession({
        session_id: sid,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "w1",
        runtime: "fake",
        handle: sid,
        cwd: repo,
        status: "running",
        started_at: w.clock.now(),
        ...(verifier ? { verifier: true } : {}),
      }),
    );
    w.runner.statusOf.set(sid, ok("running"));
    w.runner.paneOf.set(sid, ok("idle fixture"));
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  const tick = () =>
    w.tick({
      tick: {
        ctx: (ctx) => {
          Object.assign(ctx.life, { runnerFor: () => w.runner });
        },
        // The fixture repo has no origin to fetch.
        seams: {
          httpGet: async () => ({ status: 200, body: commit }),
          fetchOrigin: async () => {},
        },
      },
    });
  w.seed("A-1", "gone", "p", "w1");
  await tick();
  const verifier = w.db((s) => s.runningSessions().find((r) => r.verifier === true));
  expect(verifier).toBeDefined();
  if (verifier === undefined) return;
  w.fake.put("A-2", "Todo");
  for (let count = 1; count <= 2; count++) {
    w.db((s) => s.setIdleSince(verifier.session_id, w.clock.now()));
    w.clock.advance(301_000);
    await tick();
    expect(w.db((s) => s.getSession(verifier.session_id)?.nudges_in_attempt)).toBe(count);
    w.db((s) =>
      s.ackMessages(
        s.pendingMessages([verifier.name, verifier.session_id]).map((m) => m.id),
        [verifier.name, verifier.session_id],
      ),
    );
  }
  w.db((s) => s.setIdleSince(verifier.session_id, w.clock.now()));
  w.clock.advance(301_000);
  await tick();
  expect(w.db((s) => s.getSession(verifier.session_id)?.exit_reason)).toBe("idle");
  expect(w.db((s) => s.cardEventsOfKind("A-1", "verify.idle-paused"))).toHaveLength(1);
  expect(
    w.fake.comments.some(
      (c) => c.id === "A-1" && c.body.includes("stopped idle after 2 reminders"),
    ),
  ).toBe(true);
  expect(
    w.db((s) =>
      s
        .runningSessions()
        .filter((r) => r.role === "engineer")
        .map((r) => r.card_id),
    ),
  ).toEqual(["A-2"]);
  await tick();
  expect(w.spawns.filter((s) => s.argv.includes("--verifier"))).toHaveLength(1);
  expect(w.db((s) => s.getPmvVerdict("A-1", commit))).toBeNull();
  expect(existsSync(repo)).toBe(true);
  expect(w.db((s) => s.getWorktree("A-1", "w1"))?.path).toBe(repo);
});

describe("devd tick, stop finished", () => {
  for (const state of ["running", "waiting-in-hook"]) {
    test(`a done card's ${state} session is stopped once`, async () => {
      const w = world();
      w.fake.put("A-1", "Done");
      const id = w.seed("A-1");
      w.rows.p = [quiet("A-1", { state })];
      expect((await w.tick()).code).toBe(0);
      expect(w.runner.stops).toEqual([id]);
      expect(w.own()).toEqual([stopAct(id, "A-1")]);
      // Scan lag: the same row is still listed, but the key has its act.
      expect((await w.tick()).code).toBe(0);
      expect(w.runner.stops).toEqual([id]);
      expect(w.own()).toEqual([stopAct(id, "A-1")]);
      // The row is gone: nothing to do.
      w.rows.p = [];
      await w.tick();
      expect(w.runner.stops).toHaveLength(1);
    });
  }

  test("idle 300 and attention ok qualify", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    w.fake.put("A-2", "Done");
    const a = w.seed("A-1");
    const b = w.seed("A-2");
    w.rows.p = [quiet("A-1", { idle_s: 300 }), quiet("A-2", { attention: "ok" })];
    await w.tick();
    expect(w.runner.stops).toEqual([a, b]);
  });

  test("each unmet condition leaves the session alone", async () => {
    const w = world();
    w.fake.put("A-1", "In Progress");
    w.fake.put("A-2", "Done");
    w.fake.put("A-3", "Done");
    w.fake.put("A-4", "Done");
    w.fake.put("A-5", "Done");
    for (const c of ["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"]) w.seed(c);
    w.seed("A-7", "gone");
    w.fake.put("A-7", "Done");
    w.rows.p = [
      quiet("A-1"),
      quiet("A-2", { idle_s: 299 }),
      quiet("A-3", { tool_running: true }),
      quiet("A-4", { attention: "unread", unread_count: 1 }),
      quiet("A-5", { state: "gone" }),
      quiet("A-6"),
      quiet("A-7", { state: "gone" }),
    ];
    const r = await w.tick();
    expect(w.runner.stops).toEqual([]);
    // Only A-6, whose card the tracker cannot find, is an error.
    expect(r.code).toBe(1);
    expect(w.own()).toEqual([
      {
        kind: "tick.error",
        project: "p",
        card: "A-6",
        stage: "card",
        error: expect.any(String),
        version: VERSION,
      },
    ]);
  });

  test("the done state is the connection's, not Done, for a state without a type", async () => {
    // A state the tracker types completed is closed under any name; the name rule is for the rest.
    const tracker = new FakeTracker(
      STATES.map((x) => (x.name === "Done" ? { id: x.id, name: x.name } : x)),
    );
    const w = world({ ...ONE, connections: { c: conn("K", "Shipped") } }, { c: tracker });
    tracker.put("A-1", "Shipped");
    tracker.put("A-2", "Done");
    const a = w.seed("A-1");
    w.seed("A-2");
    w.rows.p = [quiet("A-1"), quiet("A-2")];
    await w.tick();
    expect(w.runner.stops).toEqual([a]);
  });

  test("a failed stop is an error, no act, and the next tick tries again", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    const id = w.seed("A-1");
    w.rows.p = [quiet("A-1")];
    w.runner.failingStops = 1;
    expect((await w.tick()).code).toBe(1);
    expect(w.own().map((e) => [e.kind, e.stage])).toEqual([["tick.error", "stop"]]);
    expect((await w.tick()).code).toBe(0);
    expect(w.runner.stops).toEqual([id, id]);
    expect(w.own().at(-1)).toEqual(stopAct(id, "A-1"));
  });

  test("a stop whose act cannot be recorded is a record error and is not repeated", async () => {
    const w = world();
    w.fake.put("A-1", "Done");
    const id = w.seed("A-1");
    w.rows.p = [quiet("A-1")];
    expect((await w.tick({ tick: { store: failing("tick.act") } })).code).toBe(1);
    expect(w.own().map((e) => [e.kind, e.stage])).toEqual([["tick.error", "record"]]);
    // The session is gone now; the scan would no longer list it.
    w.rows.p = [];
    await w.tick();
    expect(w.runner.stops).toEqual([id]);
  });
});

describe("devd tick, fill free slots", () => {
  test("ready cards start in the tracker order, skipping those that had an Engineer", async () => {
    const w = world();
    w.fake.put("MOX-10", "Todo");
    w.fake.put("MOX-9", "Todo");
    // `AB-CD-7` is not a Linear id: listCards refuses to cache it, so no tracker can list it and
    // the comparator test below covers that shape. `AB-7` shows the prefix sorts as text.
    w.fake.put("AB-7", "Todo");
    w.fake.put("MOX-11", "Todo", "t", "", {
      blockersComplete: false,
      blockedBy: [{ id: LinearId.parse("X-1"), done: false }],
    });
    w.fake.put("MOX-12", "Todo", "t", "", {
      blockedBy: [{ id: LinearId.parse("X-2"), done: true }],
    });
    w.fake.put("MOX-15", "Todo", "t", "", {
      blockedBy: [{ id: LinearId.parse("X-3"), done: true }],
    });
    w.fake.put("MOX-13", "Todo");
    w.fake.put("MOX-14", "Todo");
    w.fake.put("MOX-8", "In Progress");
    w.fake.put("MOX-16", "Todo");
    w.seed("MOX-13", "gone");
    w.seed("MOX-16");
    w.db((s) =>
      s.appendEvent("tick.act", {
        key: "spawn:MOX-14",
        card: "MOX-14",
        session: null,
        action: "spawn",
      }),
    );
    const r = await w.tick();
    expect(r.code).toBe(0);
    // One Engineer per pass: the first eligible card; the next pass starts the next one.
    expect(w.spawns).toEqual([{ argv: argvOf("AB-7"), cwd: "/repo/p" }]);
    // The stranded In Progress card MOX-8 has no spec PASS: it gets one blocker before AB-7 starts.
    const acts = w.own().slice(1);
    expect(acts.at(-1)).toEqual(spawnAct("AB-7"));
    expect(acts.filter((x) => String(x.key).startsWith("recover-blocker:MOX-8:"))).toHaveLength(1);
    expect(acts.filter((x) => x.card !== "MOX-8" && x.card !== "AB-7")).toEqual([]);
    // The stale rule reads every started state; the fill rule reads the ready state alone.
    const listed = w.fake.calls.filter((c) => c.op === "cardsInStates" && c.stateIds.length === 1);
    // The explicit live TL fixture also runs its ready-supply check; the stranded pass reads ready
    // once for the ready blockers, and fill reads it once.
    expect(
      listed.filter((c) => c.op === "cardsInStates" && c.stateIds[0] === "s-todo"),
    ).toHaveLength(3);
    await w.tick();
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["AB-7", "MOX-10"]);
  });

  test("two ticks start the two spec-passed cards one by one and tell the TL each time", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-10", "Todo");
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10"]);
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10", "MOX-9"]);
    const lines = w.db((s) => s.messagesOf(["tl:p"]).map((m) => m.text));
    expect(lines).toEqual([
      "devd tick: started eng:MOX-10 on a worker; no reply needed",
      "devd tick: started eng:MOX-9 on a worker; no reply needed",
    ]);
  });

  test("the sessions lock is free while a spawn runs, held again after it, and a second pass is skipped", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-10", "Todo");
    const lockDir = join(w.home, ".devd", "locks");
    const probe = () => sessionsLock({ lockDir, clock: w.clock }, 0);
    const during: boolean[] = [];
    const after: Promise<boolean>[] = [];
    const skipped: string[] = [];
    const spawn = async (argv: readonly string[], cwd: string) => {
      const l = await probe();
      during.push(l.ok);
      if (l.ok) l.value.release();
      // A tick that starts in the gap finds the pass taken and does nothing.
      const other = await w.tick({ out: (t) => skipped.push(t) });
      expect(other.code).toBe(0);
      w.spawns.push({ argv, cwd });
      return ok0();
    };
    // When the first spawn is recorded, the lock must be held again: a probe taken then fails.
    const watching = (s: Store): Store =>
      new Proxy(s, {
        get(t, prop) {
          if (prop === "appendEvent")
            return (k: string, data: Parameters<Store["appendEvent"]>[1]) => {
              if (k === "tick.act")
                after.push(
                  probe().then((l) => {
                    if (l.ok) l.value.release();
                    return l.ok;
                  }),
                );
              return t.appendEvent(k, data);
            };
          const v = Reflect.get(t, prop);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    const r = await w.tick({ tick: { seams: { spawn }, store: watching } });
    expect(r.code).toBe(0);
    expect(during).toEqual([true]);
    expect(await Promise.all(after)).toEqual([false]);
    expect(skipped).toEqual(["tick already running\n"]);
    expect(w.events("tick.skipped")).toHaveLength(1);
    const free = await probe();
    expect(free.ok).toBe(true);
    if (free.ok) free.value.release();
  });

  test("a card that got an Engineer while the lock was free is not started again", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-10", "Todo");
    w.answer((card) => {
      // Someone else starts MOX-9 while MOX-10 spawns.
      if (card === "MOX-10") w.seed("MOX-9");
      return ok0();
    });
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10"]);
    // The nested spawn is told never to place the Engineer on hq (see place.test.ts).
    expect(w.spawns.map((s) => s.argv.at(-1))).toEqual(["--no-hq"]);
  });

  test("hq-full stops filling with no error; a later tick with room spawns the card", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-10", "Todo");
    w.answer((card) => (card === "MOX-10" ? ok0() : refusal("hq-full")));
    for (let i = 0; i < 2; i++) expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10", "MOX-9"]);
    expect(w.own()).toEqual([spawnAct("MOX-10")]);
    w.answer(() => ok0());
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv[3]).slice(2)).toEqual(["MOX-9"]);
    expect(w.own()).toEqual([spawnAct("MOX-10"), spawnAct("MOX-9")]);
  });

  test("no-free-machine for one card goes on to the next card while a machine has room", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-10", "Todo");
    w.answer((card) => (card === "MOX-10" ? refusal("no-free-machine") : ok0()));
    expect((await w.tick()).code).toBe(0);
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10", "MOX-9"]);
    expect(w.own()).toEqual([
      {
        kind: "tick.act",
        key: expect.stringMatching(/^fail:MOX-10:no-free-machine:\d+$/),
        card: "MOX-10",
        session: null,
        action: "fail",
      },
      {
        kind: "tick.skip",
        project: "p",
        card: "MOX-10",
        stage: "spawn",
        reason: "devd spawn: refused no-free-machine: no room. Valid: x. Next: y",
      },
      spawnAct("MOX-9"),
    ]);
  });

  test("no-free-machine refusals in a row make one attempt", async () => {
    const w = world(ONE);
    w.fake.put("MOX-9", "Todo");
    w.answer(() => refusal("no-free-machine"));
    for (let i = 0; i < 4; i++) expect((await w.tick()).code).toBe(0);
    // The cause is unchanged, so the later passes inside its backoff make no attempt.
    expect(w.spawns).toHaveLength(1);
    expect(w.own().map((e) => e.kind)).toEqual(["tick.act", "tick.skip"]);
  });

  test("another failure is a spawn error, ends filling and is tried again", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-10", "Todo");
    w.answer(() => ({ exitCode: 1, stdout: "", stderr: "devd spawn: boom\nsecond line\n" }));
    expect((await w.tick()).code).toBe(1);
    // A refused card does not end the pass: the next card is tried too.
    expect(w.spawns).toHaveLength(2);
    expect(w.own()).toEqual([
      {
        kind: "tick.error",
        project: "p",
        card: "MOX-10",
        stage: "spawn",
        error: "devd spawn: boom",
        version: VERSION,
      },
      { kind: "tick.act", key: "fail:MOX-10:spawn", card: "MOX-10", session: null, action: "fail" },
    ]);
    await w.tick();
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10", "MOX-9", "MOX-10", "MOX-9"]);
  });

  test("an Engineer that ended with done frees its slot in the same tick and sends only the launch line", async () => {
    const config = {
      ...ONE,
      machines: { hq: { slots: 4 }, w1: { ...WORKERS.w1, slots: 1 } },
    };
    const w = world(config);
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-7", "In Review");
    const ended = w.seed("MOX-7", "running", "p", "w1");
    const gone = {
      card_id: "MOX-7",
      machine: "w1",
      state: "gone",
      attention: "gone",
      exit_reason: "done",
      unread_count: 0,
    };
    // The scan of this tick finds the Engineer ended: it marks the session gone, then lists the row.
    const scan = async () => {
      w.db((s) => s.recordSessionExit(ended, "done"));
      return { exitCode: 0, stdout: JSON.stringify({ rows: [gone] }), stderr: "" };
    };
    const told: string[][] = [];
    const tell = async (argv: readonly string[]) => {
      told.push([...argv]);
      return ok0();
    };
    const r = await w.tick({ tick: { seams: { tell, scan } } });
    expect(w.events("tick.error")).toEqual([]);
    expect(r.code).toBe(0);
    expect(w.spawns.map((x) => x.argv[3])).toEqual(["MOX-9"]);
    expect(told).toEqual([
      ["tell", "tl:p", "devd tick: started eng:MOX-9 on a worker; no reply needed"],
    ]);
    expect(w.events("tick.error")).toEqual([]);
  });

  test("a spawn that left a row is never retried", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.answer((card) => {
      w.seed(card);
      return { exitCode: 1, stdout: "", stderr: "devd spawn: late\n" };
    });
    await w.tick();
    await w.tick();
    expect(w.spawns).toHaveLength(1);
  });

  test("a spawn act that cannot be recorded is a record error; the other work goes on", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("MOX-10", "Todo");
    w.answer((card) => {
      w.seed(card);
      return ok0();
    });
    expect((await w.tick({ tick: { store: failing("tick.act", 1) } })).code).toBe(1);
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10"]);
    expect(w.own().map((e) => [e.kind, e.stage ?? e.key])).toEqual([["tick.error", "record"]]);
    // MOX-10 has an Engineer row now; the next pass starts MOX-9 and the one after starts nothing.
    await w.tick();
    await w.tick();
    expect(w.spawns.map((s) => s.argv[3])).toEqual(["MOX-10", "MOX-9"]);
  });

  test("a generic spawn failure still lets the closeout flag be written", async () => {
    const w = world();
    w.fake.put("MOX-9", "Todo");
    w.fake.put("Z-1", "In Progress");
    w.db((s) => s.appendEvent("card.landed", { card: "Z-1", connection: "c" }));
    w.clock.advance(601_000);
    w.answer(() => ({ exitCode: 1, stdout: "", stderr: "devd spawn: broke\n" }));
    expect((await w.tick()).code).toBe(1);
    expect(w.own().map((e) => [e.kind, e.stage ?? e.card])).toEqual([
      ["tick.error", "spawn"],
      ["tick.act", "MOX-9"],
      ["tick.flag", "Z-1"],
    ]);
  });
});
