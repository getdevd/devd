import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { VERSION } from "../../../src/core/version.ts";
import { wakePointer } from "../../../src/messages/pointer.ts";
import { MACHINE_CHECK_MS } from "../../../src/sessions/machine-reach.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { boxOf, EMPTY } from "../../helpers/pane-fixtures.ts";
import {
  CONFIG,
  cadence,
  NOW,
  observed,
  PASS_THROWS,
  peerExec,
  STALE,
  steady,
  uuid,
  type W,
  world,
} from "../../helpers/poll-tick-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("an unanswered EM ask is reminded while the TL pane says busy", async () => {
  const w = world();
  const id = uuid();
  w.db((s) => {
    insertOpen(s, {
      session_id: id,
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW,
    });
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "please answer",
    });
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, "busy");
  w.clock.advance(11 * 60_000);
  await w.poll();
  const reminders = w.tells("em").filter((message) => message.text.startsWith("unanswered:"));
  expect(reminders).toHaveLength(1);
  expect(reminders[0]?.text).toContain("1 requests need an answer");
  expect(reminders[0]?.text).toContain("devd messages em --json");
  expect(reminders[0]?.text).not.toContain("please answer");
  expect(w.runner.panes.get(id)).toBe("busy");
});

test("an unanswered reminder notifies an idle EM without duplicating the stored message", async () => {
  const w = world();
  const id = uuid();
  w.db((s) => {
    insertOpen(s, {
      session_id: id,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "please answer",
    });
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  w.clock.advance(11 * 60_000);
  w.db((s) => s.setIdleSince(id, w.clock.now()));
  await w.poll({}, { noRecover: true });
  const reminders = w.tells("em");
  expect(reminders).toHaveLength(1);
  // The pointer names the oldest pending message, the ask; the reminder is listed with it.
  const ask = w.db((s) => s.pendingMessages(["em"])[0]?.id);
  expect(ask).not.toBe(reminders[0]?.id);
  expect(w.events("message.pointer-pushed").map((event) => event.message)).toContain(ask);
  expect(w.runner.keysCalls).toContainEqual({
    text: w.db((s) =>
      wakePointer(
        s.pendingMessages(["em"]).filter((m) => m.from_addr !== "devd"),
        s,
      ),
    ),
  });
  await w.poll({}, { noRecover: true });
  expect(w.tells("em")).toHaveLength(1);
});

test("a failed reminder notification keeps one unread message for later delivery", async () => {
  const w = world();
  const id = uuid();
  w.db((s) => {
    insertOpen(s, {
      session_id: id,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW,
    });
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "please answer",
    });
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  w.runner.failKeys = "text";
  w.clock.advance(11 * 60_000);
  w.db((s) => s.setIdleSince(id, w.clock.now()));
  await w.poll({}, { noRecover: true });
  const reminders = w.tells("em");
  expect(reminders).toHaveLength(1);
  expect(reminders[0]?.acked_at).toBeNull();
  expect(w.events("message.pointer-pushed")).toHaveLength(0);
  w.runner.failKeys = null;
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  w.runner.keysCalls.length = 0;
  await w.poll({}, { noRecover: true });
  expect(w.tells("em")).toHaveLength(1);
  expect(w.runner.keysCalls).toContainEqual({
    text: w.db((s) => wakePointer(s.pendingMessages(["em"]), s)),
  });
});

test("tick recovers a gone EM with a pending reminder", async () => {
  const w = world();
  const id = uuid();
  w.db((s) => {
    insertOpen(s, {
      session_id: id,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "gone",
      started_at: NOW,
    });
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: "please answer",
    });
  });
  w.clock.advance(11 * 60_000);
  await w.poll();
  expect(w.tells("em")).toHaveLength(1);
  expect(w.runner.resumes.map((r) => r.session.sessionId)).toEqual([id]);
  expect(w.runner.resumes[0]?.spec.firstMessage).toContain("please answer");
});

describe("devd poll runs the tick stage on every poll", () => {
  const cases: ReadonlyArray<[string, number | undefined, number[]]> = [
    ["absent", undefined, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ["600", 600, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
  ];
  test.each(cases)("interval %s", async (_name, interval, expected) => {
    const w = world(
      interval === undefined ? CONFIG : { ...CONFIG, tick: { interval_seconds: interval } },
    );
    expect(await cadence(w, steady(10))).toEqual(expected);
  });

  test("a pass skipped by a held lock does not stop the next poll's pass", async () => {
    const w = world();
    const lock = await sessionsLock({ lockDir: join(w.home, ".devd", "locks"), clock: w.clock });
    if (!lock.ok) throw new Error(lock.error);
    try {
      await w.poll();
    } finally {
      lock.value.release();
    }
    expect(w.events("tick.skipped")).toHaveLength(1);
    expect(w.events("tick.beat")).toHaveLength(0);
    expect(await cadence(w, [60])).toEqual([0]);
  });

  test("interval_seconds 0 is a config error and exit 2", async () => {
    const w = world({ ...CONFIG, tick: { interval_seconds: 0 } });
    const r = await w.poll();
    expect(r.code).toBe(2);
    expect(r.err).toContain("interval_seconds");
    expect(w.events("tick.beat")).toHaveLength(0);
  });
});

describe("devd poll and devd tick resume a session once", () => {
  test("a crash is resumed by tick only; a second end is a flag, not a poll tell", async () => {
    const w = world();
    const id = w.seed({ card: "A-1" });
    expect((await w.poll()).code).toBe(0);
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.causes()).toEqual(["crash"]);
    expect(w.events("tick.act")).toHaveLength(1);
    // The session ends again; the next due poll flags it.
    w.db((s) => s.recordSessionExit(id, null));
    w.clock.advance(180_000);
    await w.poll();
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.events("tick.flag")).toHaveLength(1);
    expect(w.db((s) => s.messagesOf(["tl:p"])).filter((m) => m.from_addr === "poll")).toEqual([]);
    expect(w.events("session.crash-told")).toEqual([]);
  });

  test("a gone TL is still resumed by poll and told on the second end", async () => {
    const w = world();
    w.seed({ card: "", role: "tl" });
    await w.poll();
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.events("tick.act")).toEqual([]);
    w.db((s) => s.recordSessionExit(s.listSessions()[0]?.session_id ?? "", null));
    w.clock.advance(60_000);
    await w.poll();
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.tells("em").filter((m) => m.text.includes("tl:p"))).toHaveLength(1);
  });

  test("a gone Engineer with a pending message is resumed by poll, not tick", async () => {
    const w = world();
    w.seed({ card: "A-1", unread: true });
    await w.poll();
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.causes()).toEqual(["message"]);
    expect(w.events("tick.act")).toEqual([]);
  });

  test("a wall-time end is resumed once, by tick", async () => {
    const w = world();
    const id = w.seed({ card: "A-1", exit: "wall-time" });
    await w.poll();
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.causes()).toEqual(["crash"]);
    expect(w.events("tick.act")).toHaveLength(1);
    w.db((s) => s.recordSessionExit(id, "wall-time"));
    w.clock.advance(180_000);
    await w.poll();
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.events("tick.flag")).toHaveLength(1);
  });

  const raiser =
    (w: W, calls: string[]) =>
    async (card: string): Promise<CommandResult> => {
      calls.push(card);
      w.db((s) => s.appendEvent("review.cap-raised", { card, cap: 6, by: "tick" }));
      return { exitCode: 0, stdout: "", stderr: "" };
    };

  test.each(["hq", "vm"])("a first cap block on %s: tick raises, poll does not", async (m) => {
    const w = world();
    w.seed({ card: "A-1", machine: m, exit: "blocked", block: "cap" });
    const calls: string[] = [];
    await w.poll({ raiseCap: raiser(w, calls) });
    expect(calls).toEqual(["A-1"]);
    expect(w.db((s) => s.reviewBudget("A-1").cap_raised_at)).toBeNull();
    expect(w.events("review.cap-raised").filter((e) => e.by === "poll")).toEqual([]);
    expect(
      w.db((s) =>
        s.autoResumesOf(
          w.db((x) => x.listSessions()[0]?.session_id ?? ""),
          "cap",
        ),
      ),
    ).toBe(1);
  });

  test("a rebase-conflict block gets one resume, from tick", async () => {
    const w = world();
    w.seed({ card: "A-1", exit: "blocked", block: "rebase" });
    await w.poll();
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.events("tick.act")).toHaveLength(1);
    expect(w.causes()).toEqual(["rebase"]);
  });
});

test("observed exec returns empty peers and rejects unexpected commands", async () => {
  const clock = new FakeClock(NOW);
  const deps = { clock, logger: new MemoryLogger(clock) };
  const req = {
    cmd: "tailscale",
    args: ["status", "--json"],
    purpose: "test",
    timeoutMs: MACHINE_CHECK_MS,
  };
  const result = await peerExec(req, deps);
  expect(result.ok && JSON.parse(result.value.stdout)).toEqual({ Peer: {} });
  await expect(peerExec({ ...req, args: ["up"] }, deps)).rejects.toThrow("unexpected exec");
  await expect(peerExec({ ...req, cmd: "gcloud" }, deps)).rejects.toThrow("unexpected exec");
});

describe("devd poll on a worker", () => {
  test("runs no tick pass and tells no one of a stale tick", async () => {
    const w = world({ ...CONFIG, hq: { host: "hq.example", user: "devd", key: "/k" } });
    w.seed({ card: "A-1" });
    w.db((s) => s.appendEvent("tick.beat", {}));
    w.clock.advance(700_000);
    await w.poll();
    expect(w.events("tick.beat")).toHaveLength(1);
    expect(w.runner.resumes).toEqual([]);
    expect(w.tells("em")).toEqual([]);
  });
});

describe("devd poll isolates the tick stage", () => {
  test("a pass that throws is a warning and a tick.error; checkSessions ran and the sweep runs", async () => {
    const { w, over, stops } = observed();
    // The pass hook runs before tick recovery, after the observation stage.
    const resumedBefore: number[] = [];
    const tick = {
      store: (): never => {
        resumedBefore.push(w.runner.resumes.length);
        throw new Error("pass exploded");
      },
    };
    const r = await w.poll({}, { ...over, tick });
    expect(resumedBefore).toEqual([0]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("devd poll: warning: tick: pass exploded");
    expect(w.events("tick.error").map((e) => e.stage)).toEqual(["row"]);
    expect(w.events("tick.error").map((e) => e.version)).toEqual([VERSION]);
    expect(stops()).toBe(1);
    await w.poll({ scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }) });
    expect(w.runner.resumes).toHaveLength(1);
  });

  test("a pass that returns after recording an error does not stop the sweep", async () => {
    const { w, over, stops } = observed();
    const r = await w.poll(
      {
        scan: async () => {
          throw new Error("scan exploded");
        },
      },
      over,
    );
    expect(r.code).toBe(0);
    expect(w.events("tick.error").map((e) => e.stage)).toEqual(["scan"]);
    expect(w.events("tick.error").map((e) => e.version)).toEqual([VERSION]);
    expect(w.events("tick.run")).toHaveLength(1);
    expect(stops()).toBe(1);
  });

  test("checkSessions throwing is a warning and exit 1; tick and the sweep still run", async () => {
    const { w, over, stops } = observed();
    w.db((s) =>
      insertOpen(s, {
        session_id: uuid(),
        name: "eng:A-9",
        role: "engineer",
        card_id: "A-9",
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    const failing = Object.assign(Object.create(w.runner), {
      status: async () => {
        throw new Error("status exploded");
      },
    });
    let calls = 0;
    const r = await w.poll(
      { scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }) },
      { ...over, runner: () => (++calls === 1 ? failing : w.runner) },
    );
    expect(r.err).toContain("devd poll: warning: checkSessions: status exploded");
    expect(r.code).toBe(1);
    expect(w.events("tick.beat")).toHaveLength(1);
    expect(stops(1)).toBe(1);
  });

  test("pollOnce throwing is a warning and exit 1; checkSessions, tick and the sweep still run", async () => {
    const { w, over, stops } = observed({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r/o/p", connection: "c" } },
    });
    const env = new Proxy<Record<string, string | undefined>>(
      { HOME: w.home },
      {
        get: (t, k) => {
          if (k === "K") throw new Error("env exploded");
          return Reflect.get(t, k);
        },
      },
    );
    const r = await w.poll({}, { ...over, env });
    expect(r.err).toContain("devd poll: warning: pollOnce: env exploded");
    expect(r.code).toBe(1);
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.events("tick.beat")).toHaveLength(1);
    expect(stops()).toBe(1);
  });
});

describe("devd poll tells the owner when the tick is stale", () => {
  /** A world whose last tick event is `age` seconds old and whose pass throws (no new event). */
  function stale(age: number) {
    const w = world();
    w.db((s) => s.appendEvent("tick.beat", {}));
    w.clock.advance(age * 1000);
    return w;
  }
  const pollNoPass = (w: W) => w.poll({}, { tick: PASS_THROWS });

  test("601 s old: one tell and one marker; a second poll adds neither", async () => {
    const w = stale(601);
    const beat = w.events("tick.beat")[0]?.id;
    await pollNoPass(w);
    expect(w.tells("em").map((m) => m.text)).toEqual([STALE(10)]);
    expect(w.events("tick.stale-told").map((e) => e.last)).toEqual([beat]);
    await pollNoPass(w);
    expect(w.tells("em")).toHaveLength(1);
    expect(w.events("tick.stale-told")).toHaveLength(1);
  });

  test("600 s old: nothing; 659 s: 10 minutes; 660 s: 11 minutes", async () => {
    const a = stale(600);
    await pollNoPass(a);
    expect(a.tells("em")).toEqual([]);
    const b = stale(659);
    await pollNoPass(b);
    expect(b.tells("em").map((m) => m.text)).toEqual([STALE(10)]);
    const c = stale(660);
    await pollNoPass(c);
    expect(c.tells("em").map((m) => m.text)).toEqual([STALE(11)]);
  });

  test("a newer tick.skipped, 601 s later, gives one new tell and marker", async () => {
    const w = stale(601);
    await pollNoPass(w);
    w.db((s) => s.appendEvent("tick.skipped", {}));
    const skipped = w.events("tick.skipped")[0]?.id;
    w.clock.advance(601_000);
    await pollNoPass(w);
    expect(w.tells("em")).toHaveLength(2);
    expect(
      w
        .events("tick.stale-told")
        .map((e) => e.last)
        .at(-1),
    ).toBe(skipped);
    expect(w.events("tick.stale-told")).toHaveLength(2);
  });

  test("with no tick event at all there is no tell", async () => {
    const w = world();
    await w.poll({}, { tick: PASS_THROWS });
    expect(w.tells("em")).toEqual([]);
  });
});
