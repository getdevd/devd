import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { FakeOwnerHttp } from "../../helpers/fake-owner-http.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { boxOf, EMPTY, STREAMING } from "../../helpers/pane-fixtures.ts";
import {
  CONFIG,
  NOW,
  observed,
  PASS_THROWS,
  STALE,
  uuid,
  type W,
  world,
} from "../../helpers/poll-tick-world.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("devd poll with the drill switch on", () => {
  const T0 = NOW;
  const iso = (ms: number) => new Date(ms).toISOString();
  const drill = (w: W) => join(w.home, ".devd", "drill", "tick-off-until");
  const setSwitch = (w: W, text: string) => {
    mkdirSync(join(w.home, ".devd", "drill"), { recursive: true });
    writeFileSync(drill(w), text);
  };
  /** A world whose last beat is at T0, polled with a gone TL so the sweep and session check run. */
  function seeded() {
    const w = world();
    w.db((s) => s.appendEvent("tick.beat", {}));
    return w;
  }

  test("a future time: one tick.error, no beat, the sweep still runs", async () => {
    const { w, over, stops } = observed();
    const until = iso(NOW + 3_600_000);
    setSwitch(w, until);
    const r = await w.poll({}, over);
    expect(r.code).toBe(0);
    expect(r.err).toContain(`devd poll: warning: tick: drill: tick off until ${until}`);
    expect(w.events("tick.error").map((e) => e.error)).toEqual([`drill: tick off until ${until}`]);
    expect(w.events("tick.beat")).toHaveLength(0);
    expect(stops()).toBe(1);
  });

  test.each([
    ["a past time", iso(NOW - 1000)],
    ["garbage text", "tomorrow-ish"],
  ])("%s runs the pass as usual", async (_name, text) => {
    const w = world();
    setSwitch(w, text);
    await w.poll();
    expect(w.events("tick.beat")).toHaveLength(1);
    expect(w.events("tick.error")).toEqual([]);
  });

  test("a missing file runs the pass as usual", async () => {
    const w = world();
    await w.poll();
    expect(w.events("tick.beat")).toHaveLength(1);
  });

  test("a 20 minute switch: no tell at 600 s, one at 660 s, none later, a beat after it ends", async () => {
    const w = seeded();
    setSwitch(w, iso(T0 + 20 * 60_000));
    const tellsAt: Record<number, number> = {};
    for (let sec = 60; sec <= 20 * 60 + 60; sec += 60) {
      w.clock.advance(60_000);
      await w.poll();
      tellsAt[sec] = w.tells("em").length;
    }
    expect(tellsAt[600]).toBe(0);
    expect(tellsAt[660]).toBe(1);
    expect(tellsAt[1200]).toBe(1);
    expect(w.tells("em").map((m) => m.text)).toEqual([STALE(11)]);
    expect(w.events("tick.stale-told")).toHaveLength(1);
    // The switch time is T0 + 1200 s; the poll at that second is no longer "later than now".
    expect(w.events("tick.beat")).toHaveLength(3);
    expect(w.events("tick.beat")[1]?.at).toBe(T0 + 1200_000);
  });
});

describe("devd poll pushes owner messages before the tick stage", () => {
  const withFile = (extra: Record<string, unknown> = {}) => {
    const w = world({ ...CONFIG, ...extra });
    const owner = new FakeOwnerHttp();
    w.writeConfig({ ...CONFIG, owner_push: { transport_url: owner.serve() }, ...extra });
    return Object.assign(w, { owner });
  };
  test("an owner tell the tick stage writes goes out in the next poll, though the pass throws", async () => {
    const w = withFile();
    const sent = w.owner.sent;
    await w.poll({}, {});
    w.db((s) => s.appendEvent("tick.beat", {}));
    w.clock.advance(601_000);
    const res = await w.poll({}, { tick: PASS_THROWS });
    expect(res.err).toContain("pass exploded");
    expect(sent).toEqual([]);
    await w.poll({}, {});
    // The notice is stored at em, so the next poll pushes nothing to the owner.
    expect(sent).toEqual([]);
    expect(w.tells("em").map((m) => m.text)).toEqual([STALE(10)]);
  });

  const ordered = (owner: FakeOwnerHttp) => {
    const order: string[] = [];
    owner.onSend = async () => {
      order.push("push");
    };
    owner.onReceive = () => {
      order.push("reply");
    };
    return order;
  };
  const tellOwner = (w: ReturnType<typeof withFile>) => {
    w.db((s) => s.appendEvent("owner.push-start", { message: 0 }));
    w.db((s) =>
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "poll",
        to: "owner",
        text: "BLOCKED: hi",
      }),
    );
  };

  test("a tick that never returns starts after the owner push and reply ran", async () => {
    const w = withFile();
    tellOwner(w);
    const order = ordered(w.owner);
    let started: () => void = () => {};
    const tickStarted = new Promise<void>((r) => {
      started = r;
    });
    // The poll never ends here; the test waits only for the tick to start.
    void w.poll(
      {
        scan: () => {
          order.push("tick");
          started();
          return new Promise(() => {});
        },
      },
      {},
    );
    await tickStarted;
    expect(order).toEqual(["push", "reply", "tick"]);
  });

  test("a normal pass runs owner push, owner reply, then tick", async () => {
    const w = withFile();
    tellOwner(w);
    const order = ordered(w.owner);
    const res = await w.poll(
      {
        scan: async () => {
          order.push("tick");
          return { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
        },
      },
      {},
    );
    expect(res.code).toBe(0);
    expect(order).toEqual(["push", "reply", "tick"]);
  });

  test.each([
    ["a worker config", { hq: { host: "hq.net", user: "dev", key: "/keys/k" } }, []],
    // With no transport on HQ, the EM reads the owner address from the first row on.
    ["no owner_push", { owner_push: undefined }, [{ message: 1, via: "em" }]],
  ])("%s sends nothing; the start it records", async (_name, extra, starts) => {
    const w = withFile(extra);
    w.db((s) =>
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "poll",
        to: "owner",
        text: "BLOCKED: t",
      }),
    );
    const res = await w.poll({}, {});
    w.db((s) =>
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "poll",
        to: "owner",
        text: "BLOCKED: q",
      }),
    );
    await w.poll({}, {});
    expect(w.owner.sent).toEqual([]);
    expect(w.events("owner.push-start")).toMatchObject(starts);
    expect(w.events("owner.push-start")).toHaveLength(starts.length);
    expect(res.err.match(/warning: owner push/g)?.length ?? 0).toBe(0);
  });
});

describe("devd poll goes on when applying the queued moves throws", () => {
  const KEYED = {
    ...CONFIG,
    connections: {
      c1: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "KEY_C1",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
  };
  const STATES = [
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
  ];

  test("the throw is a warning, exit 1, and the later stages run; the move lands next poll", async () => {
    const w = world(KEYED);
    w.seed({ card: "A-1" });
    w.db((s) => s.setCardStage("A-2", "todo", "in_review", "test", { connection: "c1" }));
    const env = { HOME: w.home, KEY_C1: "k" };
    const down = () => {
      throw new Error("tracker down");
    };
    const res = await w.poll({}, { env, tracker: down });
    expect(res.code).toBe(1);
    expect(res.err).toContain("devd poll: warning: projectStages: tracker down\n");
    expect(res.err).not.toContain("uncaught:");
    expect(w.events("tick.beat")).toHaveLength(1);
    expect(w.runner.resumes).toHaveLength(1);
    expect(w.db((s) => s.cardTrackerRow("A-2")?.written_stage)).toBeNull();

    const fake = new FakeTracker(STATES);
    fake.put("A-2", "In Progress");
    w.clock.advance(60_000);
    await w.poll({}, { env, tracker: fakeFactory({ c1: fake }).factory });
    expect(w.db((s) => s.cardTrackerRow("A-2")?.written_stage)).toBe("in_review");
    expect(fake.cards.get("A-2")?.state.name).toBe("In Review");
  });

  test("a poll with no queued moves prints no projectStages warning", async () => {
    const w = world(KEYED);
    const fake = new FakeTracker(STATES);
    const env = { HOME: w.home, KEY_C1: "k" };
    const res = await w.poll({}, { env, tracker: fakeFactory({ c1: fake }).factory });
    expect(res.code).toBe(0);
    expect(res.err).not.toContain("projectStages");
    expect(res.err).not.toContain("uncaught:");
  });
});

/** An actual poll with one manager and no external tracker or model work. */
function managerRemindersWorld(count: number, specCount = 0) {
  const w = world({
    claude_model: CONFIG.claude_model,
    machines: { hq: { slots: 4 } },
    pane_check_daily_cap: 0,
    tick: { triage: { daily_cap: 0 } },
  });
  const id = uuid();
  const asks: number[] = [];
  const notices: number[] = [];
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
    for (let i = 0; i < count; i++)
      asks.push(
        s.addMessage({
          kind: "session-ask",
          type: "ask",
          from: `tl:p${i}`,
          to: "em",
          text: "same question",
        }),
      );
    for (let i = 0; i < specCount; i++) {
      const notice = s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p",
        to: "em",
        text: "cap notice",
      });
      s.appendEvent("spec.cap-noticed", { card: `A-${i + 1}`, message: notice, to: "em" });
      notices.push(notice);
    }
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, "busy");
  w.clock.advance(11 * 60_000);
  w.db((s) => s.setIdleSince(id, w.clock.now()));
  const interactions = () =>
    w.runner.reads.filter(
      (r) => r.sessionId === id && ["pane", "activity", "idle"].includes(r.verb),
    ).length + w.runner.keysCalls.length;
  return { ...w, id, asks, notices, interactions };
}

test("a complete poll bounds busy manager interactions across independent reminders", async () => {
  const measured: { total: number; tickTells: number }[] = [];
  for (const count of [1, 8]) {
    const w = managerRemindersWorld(count);
    const result = await w.poll();
    expect(result.code).toBe(0);
    expect(w.tells("em")).toHaveLength(1);
    expect(w.db((s) => s.messagesOf(["em"]).filter((m) => m.type === "ask"))).toHaveLength(count);
    expect(w.db((s) => s.messagesOf(["em"]).every((m) => m.acked_at === null))).toBe(true);
    expect(w.events("message.pointer-pushed")).toHaveLength(0);
    expect(w.runner.keysCalls).toHaveLength(0);
    expect(w.events("tick.beat")).toHaveLength(1);
    expect(w.events("tick.timing")).toHaveLength(0);
    // The audit stores each unanswered-ask finding itself: no tell call, one message per ask.
    const tickTells = w.db((st) => messagesOfKind(st, "audit-ask-unanswered").length);
    expect(tickTells).toBe(count);
    measured.push({ total: w.interactions(), tickTells });
  }
  const one = measured[0];
  const eight = measured[1];
  if (one === undefined || eight === undefined) throw new Error("missing poll measurements");
  // Tells only store messages; tick checks the busy manager once per pass.
  expect(eight.total).toBe(one.total);
});

/** The next tick sends a single pointer to the oldest pending item. */
async function deliverReminders(w: ReturnType<typeof managerRemindersWorld>) {
  const newest = w.db((s) => s.pendingMessages(["em"])[0]);
  w.runner.panes.set(w.id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(w.id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  expect((await w.command(["tick"])).code).toBe(0);
  expect(w.events("message.pointer-pushed").map((e) => e.message)).toEqual([newest?.id]);
  expect(w.db((s) => s.pendingMessages(["em"]).every((m) => m.acked_at === null))).toBe(true);
}

test("one tick notification covers the committed ask and spec reminder batch", async () => {
  for (const count of [0, 8]) {
    const w = managerRemindersWorld(count, 2);
    const result = await w.poll();
    expect(result.code).toBe(0);
    expect(w.events("spec.cap-reminded")).toHaveLength(2);
    expect(w.tells("em")).toHaveLength(count === 0 ? 1 : 2);
    expect(w.events("message.pointer-pushed")).toHaveLength(0);
    await deliverReminders(w);
    await w.poll();
    expect(w.tells("em")).toHaveLength(count === 0 ? 1 : 2);
  }
});

test("spec fallback survives unanswered reminder rollback before tick delivery", async () => {
  const w = managerRemindersWorld(2, 2);
  const db = new Database(join(w.home, ".devd", "devd.db"));
  try {
    db.run(`CREATE TRIGGER fail_reminder BEFORE INSERT ON unanswered_ask_alerts
      BEGIN SELECT RAISE(ABORT, 'synthetic cadence failure'); END`);
    const result = await w.poll();
    expect(result.code).toBe(0);
    expect(w.events("spec.cap-reminded")).toHaveLength(2);
    expect(w.tells("em")).toHaveLength(1);
    expect(db.query("SELECT * FROM unanswered_ask_alerts").all()).toHaveLength(0);
    expect(w.events("message.pointer-pushed")).toHaveLength(0);
    expect(w.events("tick.beat")).toHaveLength(1);
    await deliverReminders(w);
    db.run("DROP TRIGGER fail_reminder");
    await w.poll();
    expect(w.tells("em")).toHaveLength(2);
    expect(db.query("SELECT * FROM unanswered_ask_alerts").all()).toHaveLength(2);
  } finally {
    db.close();
  }
});

test("the reminder pointer exposes every pending item and a delivery-time arrival", async () => {
  const w = managerRemindersWorld(8, 2);
  expect((await w.poll()).code).toBe(0);
  expect(w.runner.keysCalls).toHaveLength(0);
  w.runner.panes.set(w.id, EMPTY);
  w.runner.failKeys = "text";
  expect((await w.poll()).code).toBe(0);
  expect(w.events("message.pointer-pushed")).toHaveLength(0);
  const reminders = w.tells("em").map((m) => m.id);
  expect(reminders).toHaveLength(2);
  const newest = reminders.at(-1);
  const oldest = w.db((s) => s.pendingMessages(["em"])[0]?.id);
  let arrival = 0;
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.failKeys = null;
  w.runner.keysCalls.length = 0;
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (typeof keys === "object") {
      expect(keys.text).toContain(`new message`);
      expect(keys.text).toContain(`${oldest}`);
      arrival = w.db((s) =>
        s.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "tl:p",
          to: "em",
          text: "new arrival",
        }),
      );
      w.runner.panes.set(w.id, boxOf(keys.text));
    } else {
      w.runner.panes.set(w.id, STREAMING);
    }
    return result;
  };
  expect((await w.poll()).code).toBe(0);
  expect(arrival).toBeGreaterThan(newest ?? 0);
  expect(w.runner.keysCalls).toHaveLength(2);
  // Tick records the submitted pointer so later passes do not submit it again.
  expect(w.events("message.pointer-pushed").map((e) => e.message)).toEqual([oldest]);
  const inbox = await w.command(
    ["inbox", "--json", "--peek"],
    {},
    {
      env: { HOME: w.home, DEVD_SESSION_ID: w.id, DEVD_SESSION_SECRET: "test-secret" },
    },
  );
  expect(inbox.code).toBe(0);
  // With no owner transport the EM also lists the poll's rows to the owner.
  const listed: { id: number; to_addr: string }[] = JSON.parse(inbox.out).messages;
  // The poll's own notices are stored at em and listed too: they are not the rows under test.
  const polled = new Set(
    w
      .db((s) => s.messagesOf(["em"]))
      .filter((m) => m.message_kind === "login-missing" || m.from_addr === "devd")
      .map((m) => m.id),
  );
  expect(listed.filter((m) => m.to_addr !== "owner" && !polled.has(m.id)).map((m) => m.id)).toEqual(
    [...w.asks, ...w.notices, ...reminders, arrival].sort((a, b) => a - b),
  );
  expect(w.db((s) => s.messagesOf(["em"]).every((m) => m.acked_at === null))).toBe(true);
  expect((await w.poll()).code).toBe(0);
  expect(w.runner.keysCalls).toHaveLength(2);
  expect(w.tells("em")).toHaveLength(2);
});

test("actual poll honors a linked answer and repeats the other ask at thirty minutes", async () => {
  const w = managerRemindersWorld(2);
  expect((await w.poll()).code).toBe(0);
  const first = w.tells("em");
  expect(first).toHaveLength(1);
  const asEm = { env: { HOME: w.home, DEVD_SESSION_ID: w.id, DEVD_SESSION_SECRET: "test-secret" } };
  expect((await w.command(["answer", String(w.asks[0]), "resolved"], {}, asEm)).code).toBe(0);
  expect((await w.command(["ack", String(w.asks[1])], {}, asEm)).code).toBe(0);
  w.clock.advance(30 * 60_000 - 1);
  expect((await w.poll()).code).toBe(0);
  expect(w.tells("em")).toHaveLength(1);
  w.clock.advance(1);
  expect((await w.poll()).code).toBe(0);
  expect(w.tells("em").map((m) => m.text)).toEqual([
    ...first.map((m) => m.text),
    `unanswered: 1 requests need an answer. Recent request IDs: ${w.asks[1]}. Full originals (filter IDs before display): devd messages em --json`,
  ]);
  expect(w.db((s) => first.every((m) => s.getMessage(m.id)?.acked_at !== null))).toBe(true);
});

test("poll scans projects before a bounded triage timeout and keeps the failure private", async () => {
  const { triageProviders } = await import("../../../src/tick/triage-providers/index.ts");
  const w = world({ ...CONFIG, tick: { triage: { provider: "fake" } } });
  const id = uuid();
  w.db((s) =>
    insertOpen(s, {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW,
    }),
  );
  w.runner.statusOf.set(id, ok("running"));
  w.runner.onMachine = [{ sessionId: id, name: "eng:A-1" }];
  w.runner.panes.set(id, "private-timeout-sentinel\n");
  const order: string[] = [];
  let triageStarted = () => {};
  const started = new Promise<void>((resolve) => {
    triageStarted = resolve;
  });
  triageProviders.fake = async () => {
    order.push("triage");
    triageStarted();
    return new Promise<string>(() => {});
  };
  try {
    // The first poll sees the pane; 2 minutes later it is idle and goes to triage.
    const rows = async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" });
    expect((await w.poll({ scan: rows })).code).toBe(0);
    expect(order).toEqual([]);
    w.clock.advance(2 * 60_000);
    const pending = w.poll({
      scan: async () => {
        order.push("scan");
        return { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
      },
    });
    // Wait for the triage start itself; a poll that ends first also stops the wait.
    await Promise.race([started, pending]);
    expect(order).toEqual(["scan", "triage"]);
    w.clock.advance(29_999);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(w.events("audit.triage-unsure")).toHaveLength(0);
    w.clock.advance(1);
    const result = await pending;
    expect(result.code).toBe(0);
    expect(w.events("audit.triage-unsure")).toHaveLength(1);
    expect(JSON.stringify(w.events("audit.triage-unsure"))).not.toContain(
      "private-timeout-sentinel",
    );
    expect(JSON.stringify(w.db((s) => s.messagesOf(["owner", "em", "tl:p"])))).not.toContain(
      "private-timeout-sentinel",
    );
  } finally {
    delete triageProviders.fake;
  }
});

test("poll clears a trust prompt without calling the configured classifier", async () => {
  const { triageProviders } = await import("../../../src/tick/triage-providers/index.ts");
  const { resetTrustPromptMemory } = await import("../../../src/tick/trust-prompt.ts");
  resetTrustPromptMemory();
  const w = world({ ...CONFIG, tick: { triage: { provider: "fake" } } });
  const id = uuid();
  w.db((s) =>
    insertOpen(s, {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW,
    }),
  );
  w.runner.statusOf.set(id, ok("running"));
  w.runner.onMachine = [{ sessionId: id, name: "eng:A-1" }];
  w.runner.panes.set(id, "❯ 1. Yes, I trust this folder\n  2. No, exit\n  Enter to confirm\n");
  let calls = 0;
  triageProviders.fake = async () => {
    calls++;
    return '{"state":"working","reason":"ok"}';
  };
  try {
    const result = await w.poll({
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
    });
    expect(result.code).toBe(0);
    expect(w.runner.keysCalls).toContain("Enter");
    expect(calls).toBe(0);
    expect(w.events("tick.trust-prompt-cleared")).toHaveLength(1);
  } finally {
    delete triageProviders.fake;
    resetTrustPromptMemory();
  }
});

test("poll keeps a classifier error and pane text out of messages", async () => {
  const { triageProviders } = await import("../../../src/tick/triage-providers/index.ts");
  const w = world({ ...CONFIG, tick: { triage: { provider: "fake" } } });
  const id = uuid();
  w.db((s) =>
    insertOpen(s, {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW,
    }),
  );
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, "private-error-pane-sentinel\n");
  let calls = 0;
  triageProviders.fake = async () => {
    calls++;
    throw new Error("private-provider-error-sentinel");
  };
  try {
    const scan = async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" });
    expect((await w.poll({ scan })).code).toBe(0);
    w.clock.advance(2 * 60_000);
    expect((await w.poll({ scan })).code).toBe(0);
    expect(calls).toBe(1);
    expect(w.events("audit.triage-unsure")[0]?.reason).toBe("other");
    const visible = JSON.stringify([
      w.events("audit.triage-unsure"),
      w.db((s) => s.messagesOf(["owner", "em", "tl:p"])),
    ]);
    expect(visible).not.toContain("private-error-pane-sentinel");
    expect(visible).not.toContain("private-provider-error-sentinel");
  } finally {
    delete triageProviders.fake;
  }
});

test("tick coalesces an outstanding pointer until its message is acked", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  expect((await w.command(["tell", "em", "first"])).code).toBe(0);
  expect((await w.command(["tick"])).code).toBe(0);
  const first = w.db((s) => s.pendingMessages(["em"])[0]);
  expect(first).toBeDefined();
  expect(w.events("message.pointer-pushed").map((e) => e.message)).toEqual([first?.id]);
  expect((await w.command(["tell", "em", "second"])).code).toBe(0);
  // A second pointer waits for the spacing after the first.
  w.clock.advance(301_000);
  expect((await w.command(["tick"])).code).toBe(0);
  // The pointer names the oldest message that is still pending; nothing hides the first.
  expect(w.events("message.pointer-pushed").map((e) => e.message)).toEqual([first?.id, first?.id]);
  const env = {
    HOME: w.home,
    DEVD_SESSION_ID: id,
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_ROLE: "em",
  };
  expect((await w.command(["inbox", "--peek"], {}, { env })).out).toContain("second");
  expect((await w.command(["ack", String(first?.id)], {}, { env })).code).toBe(0);
  w.clock.advance(301_000);
  expect((await w.command(["tick"])).code).toBe(0);
  const remaining = w
    .db((s) => s.pendingMessages(["em"]))
    .filter((m) => m.from_addr !== "poll" && m.from_addr !== "devd");
  expect(remaining.map((m) => m.text)).toEqual(["second"]);
  expect(w.events("message.pointer-pushed").map((e) => e.message)).toEqual([
    first?.id,
    first?.id,
    remaining[0]?.id,
  ]);
});

test("busy and failed pane delivery leave the message for tick to retry", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, STREAMING);
  expect((await w.command(["tell", "em", "retry me"])).code).toBe(0);
  await w.command(["tick"]);
  expect(w.runner.keysCalls).toHaveLength(0);
  expect(w.events("message.pointer-pushed")).toHaveLength(0);
  w.runner.panes.set(id, EMPTY);
  w.runner.failKeys = "text";
  await w.command(["tick"]);
  expect(w.events("message.pointer-pushed")).toHaveLength(0);
  expect(w.db((s) => s.pendingMessages(["em"])[0]?.acked_at)).toBeNull();
  w.runner.failKeys = null;
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  await w.command(["tick"]);
  expect(w.events("message.pointer-pushed")).toHaveLength(1);
  expect(w.db((s) => s.pendingMessages(["em"])[0]?.acked_at)).toBeNull();
});

test("prompt and stop hooks leave pending messages untouched", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "pending hook control",
    });
  });
  const env = {
    HOME: w.home,
    DEVD_SESSION_ID: id,
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_ROLE: "em",
  };
  const prompt = await w.command(["hook", "UserPromptSubmit"], {}, { env });
  const stop = await w.command(["hook", "Stop"], {}, { env });
  expect(prompt.code).toBe(0);
  expect(stop.code).toBe(0);
  // The prompt hook lists the pending message and acks none; the stop hook prints nothing.
  expect(prompt.out).toContain("pending hook control");
  expect(stop.out).not.toContain("pending hook control");
  expect(w.db((s) => s.pendingMessages(["em"]).map((m) => m.text))).toEqual([
    "pending hook control",
  ]);
  expect(w.db((s) => s.getSession(id)?.idle_since)).not.toBeNull();
});

test("a pending pointer does not suppress recovery of its manager", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    const message = s.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "pending",
    });
    s.appendEvent("message.pointer-pushed", { message });
    s.recordSessionExit(id, null);
  });
  w.runner.statusOf.set(id, ok("stopped"));
  await w.command(["tick"]);
  // The message is still pending whatever pointer was pushed, so recovery resumes for it.
  expect(w.causes()).toEqual(["message"]);
  expect(w.runner.resumes).toHaveLength(1);
  // The resume text carries the message, so the wake acks it.
  expect(w.db((s) => s.pendingMessages(["em"]))).toEqual([]);
  expect(w.db((s) => s.messagesOf(["em"]).map((m) => m.text))).toEqual(["pending"]);
});

test("a failed session refresh prevents delivery until a later successful poll", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusFails.add(id);
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  expect((await w.command(["tell", "em", "refresh failure control"])).code).toBe(0);
  await w.poll();
  expect(w.runner.keysCalls).toHaveLength(0);
  expect(w.events("message.pointer-pushed")).toHaveLength(0);
  w.runner.statusFails.delete(id);
  w.runner.statusOf.set(id, ok("running"));
  await w.poll();
  expect(w.events("message.pointer-pushed")).toHaveLength(1);
});

test("tick settles messages for a gone engineer whose card is done", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
  const id = uuid();
  const message = w.db((s) => {
    insertOpen(s, {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.recordSessionExit(id, "done");
    s.appendEvent("card.done", { card: "A-1", session: id });
    s.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      state_name: "Done",
      url: "u",
      refreshed_at: 2,
    });
    return s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:A-1",
      text: "settle me",
    });
  });
  await w.command(["tick"]);
  expect(w.runner.resumes).toHaveLength(0);
  expect(w.db((s) => s.getMessage(message)?.acked_at)).not.toBeNull();
});

test("tick retains stalled manager recovery when there is no outstanding pointer", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "stalled",
    });
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.activityOf.set(id, ok({ quiet_s: 600, tool_running: false }));
  w.clock.advance(6 * 60_000);
  await w.command(["tick"]);
  expect(w.runner.resumes).toHaveLength(1);
  expect(w.causes()).toEqual(["message"]);
});

test("a concurrent tick and a new arrival do not duplicate an in-flight pointer", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.panes.set(id, EMPTY);
  w.runner.statusOf.set(id, ok("running"));
  const send = w.runner.sendKeys.bind(w.runner);
  let skipped = false;
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (typeof keys === "object") {
      expect((await w.command(["tell", "em", "arrived during delivery"])).code).toBe(0);
      skipped = (await w.command(["tick"])).out.includes("tick already running");
      w.runner.panes.set(id, boxOf(keys.text));
    } else w.runner.panes.set(id, EMPTY);
    return result;
  };
  expect((await w.command(["tell", "em", "first"])).code).toBe(0);
  await w.command(["tick"]);
  expect(skipped).toBe(true);
  expect(w.events("message.pointer-pushed")).toHaveLength(1);
  expect(w.db((s) => s.pendingMessages(["em"]).map((m) => m.text))).toEqual([
    "first",
    "arrived during delivery",
  ]);
  w.clock.advance(301_000);
  await w.command(["tick"]);
  // The second pointer names the older message again; the arrival waits its turn.
  const first = w.db((s) => s.pendingMessages(["em"])[0]?.id);
  expect(w.events("message.pointer-pushed").map((e) => e.message)).toEqual([first, first]);
});

test("an explicit stop holds a pending message across later ticks", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.recordSessionExit(id, "stop");
  });
  // An explicit stop is held: the tell is stored and says it is not delivered.
  expect((await w.command(["tell", "em", "stay stopped"])).code).toBe(1);
  await w.command(["tick"]);
  await w.command(["tick"]);
  expect(w.runner.resumes).toHaveLength(0);
  expect(w.runner.keysCalls).toHaveLength(0);
  expect(w.db((s) => s.pendingMessages(["em"]).map((m) => m.text))).toEqual(["stay stopped"]);
});

test("an answer cannot revive an explicitly stopped asker on later ticks", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
  const asker = uuid();
  const em = uuid();
  const ask = w.db((s) => {
    for (const [id, name, role] of [
      [asker, "eng:A-1", "engineer"],
      [em, "em", "em"],
    ] satisfies Array<[string, string, "engineer" | "em"]>) {
      insertOpen(s, {
        session_id: id,
        name,
        role,
        card_id: role === "engineer" ? "A-1" : null,
        project: role === "engineer" ? "p" : null,
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: w.home,
        status: "running",
        started_at: NOW,
      });
    }
    const id = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: asker,
      to: em,
      text: "which?",
    });
    s.recordSessionExit(asker, "stop");
    return id;
  });
  const answer = await w.command(
    ["answer", String(ask), "blue"],
    {},
    { env: { HOME: w.home, DEVD_SESSION_ID: em, DEVD_SESSION_SECRET: "test-secret" } },
  );
  expect(answer.code).toBe(1);
  expect(answer.err).toContain("not delivered");
  for (let n = 0; n < 2; n++) expect((await w.command(["tick"])).code).toBe(0);
  expect(w.runner.resumes).toEqual([]);
  expect(w.db((s) => s.getSession(asker))).toMatchObject({ status: "gone", exit_reason: "stop" });
  expect(w.db((s) => s.pendingMessages([asker]).map((m) => m.text))).toEqual(["blue"]);
});

test("tick delivers pending pointers before optional project classification", async () => {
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.panes.set(id, EMPTY);
  w.runner.statusOf.set(id, ok("running"));
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  expect((await w.command(["tell", "em", "before classification"])).code).toBe(0);
  let deliveredBeforeScan = false;
  await w.command(["tick"], {
    scan: async () => {
      deliveredBeforeScan = w.events("message.pointer-pushed").length === 1;
      return { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
    },
  });
  expect(deliveredBeforeScan).toBe(true);
});

test("ask and answer stay durable and readable with tick offline", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
  const em = uuid();
  const engineer = uuid();
  w.db((s) => {
    insertOpen(s, {
      session_id: em,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: em,
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    insertOpen(s, {
      session_id: engineer,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: engineer,
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(em, NOW);
  });
  const emEnv = {
    HOME: w.home,
    DEVD_SESSION_ID: em,
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_ROLE: "em",
  };
  const engineerEnv = {
    HOME: w.home,
    DEVD_SESSION_ID: engineer,
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_ROLE: "engineer",
    DEVD_CARD: "A-1",
    DEVD_PROJECT: "p",
  };
  expect((await w.command(["ask", "eng:A-1", "offline question"], {}, { env: emEnv })).code).toBe(
    0,
  );
  const ask = w.db((s) => s.pendingMessages(["eng:A-1"])[0]);
  expect(ask?.text).toBe("offline question");
  expect((await w.command(["inbox"], {}, { env: engineerEnv })).out).toContain("offline question");
  expect(
    (await w.command(["answer", String(ask?.id), "offline answer"], {}, { env: engineerEnv })).code,
  ).toBe(0);
  expect((await w.command(["inbox"], {}, { env: emEnv })).out).toContain("offline answer");
  expect(w.runner.keysCalls).toHaveLength(0);
  expect(w.runner.resumes).toHaveLength(0);
});

test("manual tell --pane submits a pointer and keeps the message unread with tick offline", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
  });
  w.runner.panes.set(id, EMPTY);
  w.runner.statusOf.set(id, ok("running"));
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  const result = await w.command(["tell", id, "manual action", "--pane"]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("typed");
  expect(
    w.runner.keysCalls.some((k) => typeof k === "object" && k.text.includes("devd inbox")),
  ).toBe(true);
  expect(w.db((s) => s.messagesOf([id])[0]?.acked_at)).toBeNull();
  expect(w.db((s) => s.pendingMessages([id]).map((m) => m.text))).toEqual(["manual action"]);
  expect(w.events("tick.beat")).toHaveLength(0);
});

test("failed typing records no wake; a later actual TL prompt records one", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  w.runner.failKeys = "text";
  expect((await w.command(["tell", id, "wake reason"])).code).toBe(0);
  await w.command(["tick"]);
  expect(w.db((s) => s.wakeCounts(0))).toEqual([]);
  w.runner.failKeys = null;
  const send = w.runner.sendKeys.bind(w.runner);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  await w.command(["tick"]);
  expect(w.db((s) => s.wakeCounts(0))).toEqual([]);
  const env = {
    HOME: w.home,
    DEVD_SESSION_ID: id,
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_ROLE: "tl",
    DEVD_PROJECT: "p",
  };
  expect((await w.command(["hook", "UserPromptSubmit"], {}, { env })).code).toBe(0);
  expect(w.db((s) => s.wakeCounts(0))).toEqual([{ cause: "owner", count: 1 }]);
  await w.command(["tick"]);
  expect(w.db((s) => s.wakeCounts(0))).toEqual([{ cause: "owner", count: 1 }]);
});

test("TL recovery leaves wake accounting to the actual prompt hook", async () => {
  const w = world();
  const id = w.seed({ card: "", role: "tl", exit: "blocked", unread: true });
  w.runner.failingResumes = 1;
  await w.command(["tick"]);
  expect(w.db((s) => s.wakeCounts(0))).toEqual([]);
  w.runner.failingResumes = 0;
  await w.command(["tick"]);
  // This fake runner does not run the real prompt hook.
  expect(w.db((s) => s.wakeCounts(0))).toEqual([]);
  // The resume text carries the message and acks it.
  expect(w.db((s) => s.pendingMessages(["tl:p"]))).toHaveLength(0);
  expect(w.db((s) => s.getSession(id)?.status)).toBe("running");
});

test("tick timeout after Enter keeps the submitted pointer outstanding", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  const pane = w.runner.pane.bind(w.runner);
  let entered = false;
  let enterSent: () => void = () => {};
  const enteredPromise = new Promise<void>((resolve) => {
    enterSent = resolve;
  });
  let finishPane: (value: ReturnType<typeof ok<string>>) => void = () => {};
  const pendingPane = new Promise<ReturnType<typeof ok<string>>>((resolve) => {
    finishPane = resolve;
  });
  w.runner.pane = async (session, lines, options) =>
    entered ? pendingPane : pane(session, lines, options);
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (typeof keys === "object") w.runner.panes.set(id, boxOf(keys.text));
    else {
      entered = true;
      enterSent();
    }
    return result;
  };
  expect((await w.command(["tell", id, "timeout after Enter"])).code).toBe(0);
  const first = w.command(["tick"]);
  await enteredPromise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(w.events("message.pointer-pushed")).toHaveLength(1);
  w.clock.advance(31_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  w.runner.pane = pane;
  finishPane(ok(EMPTY));
  await first;
  await new Promise<void>((resolve) => setImmediate(resolve));
  w.runner.panes.set(id, EMPTY);
  await w.command(["tick"]);
  expect(w.runner.keysCalls.filter((keys) => keys === "Enter")).toHaveLength(1);
  expect(w.events("message.pointer-pushed")).toHaveLength(1);
  expect(w.db((s) => s.wakeCounts(0))).toEqual([]);
  expect(w.db((s) => s.pendingMessages([id]))).toHaveLength(1);
});

test("a concurrent explicit stop waits for the tick's session lock and remains authoritative", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  let releaseTyping: () => void = () => {};
  const typingGate = new Promise<void>((resolve) => {
    releaseTyping = resolve;
  });
  let typingStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    typingStarted = resolve;
  });
  let stopWaiting: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    stopWaiting = resolve;
  });
  let releaseStop: () => void = () => {};
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  w.runner.sendKeys = async (session, keys) => {
    if (typeof keys === "object") {
      typingStarted();
      await typingGate;
    }
    const result = await send(session, keys);
    if (result.ok) w.runner.panes.set(id, typeof keys === "object" ? boxOf(keys.text) : EMPTY);
    return result;
  };
  expect((await w.command(["tell", "em", "stop race"])).code).toBe(0);
  const tick = w.command(["tick"]);
  await started;
  const stopClock = {
    now: () => w.clock.now(),
    timer: (ms: number, fn: () => void) => w.clock.timer(ms, fn),
    sleep: async () => {
      stopWaiting();
      await stopGate;
    },
  };
  const stop = w.command(["stop", "em"], {}, { clock: stopClock });
  await waiting;
  expect(w.db((s) => s.getSession(id)?.status)).toBe("running");
  releaseTyping();
  await tick;
  releaseStop();
  expect((await stop).code).toBe(0);
  expect(w.db((s) => s.getSession(id))).toMatchObject({ status: "gone", exit_reason: "stop" });
  await w.command(["tick"]);
  expect(w.runner.resumes).toHaveLength(0);
});

test("an Enter completing after tick timeout cannot submit a duplicate pointer", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  let enterStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    enterStarted = resolve;
  });
  let finishEnter: () => void = () => {};
  const pendingEnter = new Promise<void>((resolve) => {
    finishEnter = resolve;
  });
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (typeof keys === "object") w.runner.panes.set(id, boxOf(keys.text));
    else {
      w.runner.panes.set(id, EMPTY);
      enterStarted();
      await pendingEnter;
    }
    return result;
  };
  expect((await w.command(["tell", "em", "late Enter"])).code).toBe(0);
  const tick = w.command(["tick"]);
  await started;
  expect(w.events("message.pointer-pushed")).toHaveLength(0);
  w.clock.advance(31_000);
  await tick;
  expect(w.events("message.pointer-pushed")).toHaveLength(1);
  finishEnter();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await w.command(["tick"]);
  expect(w.runner.keysCalls.filter((keys) => keys === "Enter")).toHaveLength(1);
  expect(w.events("message.pointer-pushed")).toHaveLength(1);
  expect(w.db((s) => s.pendingMessages(["em"]).map((m) => m.text))).toEqual(["late Enter"]);
});

test("a failed uncertain-pointer marker warns and late Enter does not write again", async () => {
  const w = world({ claude_model: "m", machines: { hq: { slots: 4 } } });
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
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  let entered: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finish: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (typeof keys === "object") w.runner.panes.set(id, boxOf(keys.text));
    else {
      w.runner.panes.set(id, EMPTY);
      entered();
      await gate;
    }
    return result;
  };
  expect((await w.command(["tell", "em", "marker failure"])).code).toBe(0);
  let markerWrites = 0;
  const tick = w.command(
    ["tick"],
    {},
    {
      tick: {
        ctx: (ctx) => {
          const append = ctx.life.store.appendEvent.bind(ctx.life.store);
          ctx.life.store.appendEvent = (kind, data) => {
            if (kind === "message.pointer-pushed") {
              markerWrites++;
              throw new Error("marker disk failure");
            }
            return append(kind, data);
          };
        },
      },
    },
  );
  await started;
  w.clock.advance(31_000);
  const result = await tick;
  expect(result.err).toContain("could not record uncertain pointer: marker disk failure");
  expect(markerWrites).toBe(1);
  expect(w.events("message.pointer-pushed")).toHaveLength(0);
  finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(markerWrites).toBe(1);
  expect(w.db((s) => s.pendingMessages(["em"]))).toHaveLength(1);
});

describe("devd poll disk check", () => {
  const LOW = { probe: fakeProbe({ freeDiskBytes: () => 4 * 2 ** 30 }) };
  const DISK =
    /^BLOCKED: devd disk is low: the filesystem of the devd home has 4\.0 GiB free, under 5 GiB/;

  test("a low disk tells the owner once, with no project and the tick off", async () => {
    const w = world({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } });
    mkdirSync(join(w.home, ".devd", "drill"), { recursive: true });
    writeFileSync(
      join(w.home, ".devd", "drill", "tick-off-until"),
      new Date(NOW + 3_600_000).toISOString(),
    );
    await w.poll({}, LOW);
    await w.poll({}, LOW);
    const told = w.tells("em").filter((m) => DISK.test(m.text));
    expect(told).toHaveLength(1);
    expect(w.events("alarm.state")).toHaveLength(1);
    await w.poll();
    expect(w.events("alarm.state")).toHaveLength(2);
    expect(w.tells("em").filter((m) => DISK.test(m.text))).toHaveLength(1);
  });

  test("a worker reads no disk", async () => {
    let reads = 0;
    const w = world({ ...CONFIG, hq: { host: "hq.net", user: "dev", key: "/keys/k" } });
    await w.poll(
      {},
      {
        probe: fakeProbe({
          freeDiskBytes: () => {
            reads++;
            return 4 * 2 ** 30;
          },
        }),
      },
    );
    expect(reads).toBe(0);
    expect(w.events("disk.flag")).toEqual([]);
  });
});

test("a known-idle Engineer retries a staged pointer after one dropped Enter and a new arrival", async () => {
  const w = world();
  const id = uuid();
  const message = w.db((s) => {
    insertOpen(s, {
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: w.home,
      status: "running",
      started_at: NOW,
    });
    s.setIdleSince(id, NOW);
    return s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: id,
      text: "retry once",
    });
  });
  w.runner.statusOf.set(id, ok("running"));
  w.runner.panes.set(id, EMPTY);
  const send = w.runner.sendKeys.bind(w.runner);
  let enters = 0;
  w.runner.sendKeys = async (session, keys) => {
    const result = await send(session, keys);
    if (typeof keys === "object") w.runner.panes.set(id, boxOf(keys.text));
    else if (keys === "Enter" && ++enters === 2) w.runner.panes.set(id, EMPTY);
    return result;
  };
  await w.command(["tick"]);
  expect(enters).toBe(1);
  const newer = w.db((s) =>
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: id,
      text: "new arrival",
    }),
  );
  w.clock.advance(301_000);
  await w.command(["tick"]);
  expect(enters).toBe(2);
  expect(w.runner.keysCalls.filter((keys) => typeof keys === "object")).toHaveLength(1);
  expect(w.events("message.pointer-pushed").map((e) => e.message)).toEqual([message, message]);
  expect(w.db((s) => s.pendingMessages([id]).map((m) => m.id))).toEqual([message, newer]);
});
