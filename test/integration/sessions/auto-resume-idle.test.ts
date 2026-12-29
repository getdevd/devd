import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { as, extra, row } from "../../helpers/auto-resume.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { boxOf } from "../../helpers/pane-fixtures.ts";

describe("automatic resume", () => {
  test("the Stop hook marks idle without delivering; the prompt hook clears idle", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    const active = JSON.stringify({ stop_hook_active: true });
    t.db((s) => s.setBlocksInRow(ID1, 8));
    const clock = new FakeClock(2_000_000);
    await t.cli(["hook", "Stop"], t.worktree("A-1"), as(ID1), active, clock);
    expect(row(t)?.idle_since).toBe(2_000_000);

    t.db((s) => {
      s.setBlocksInRow(ID1, 0);
      s.setIdleSince(ID1, null);
    });
    const waited = new FakeClock(3_000_000);
    await t.cli(["hook", "Stop"], t.worktree("A-1"), as(ID1), active, waited);
    expect(row(t)?.idle_since).toBe(3_000_000);

    t.db((s) =>
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: "eng:A-1",
        text: "x",
      }),
    );
    const out = await t.cli(["hook", "Stop"], t.worktree("A-1"), as(ID1), active, waited);
    expect(out.out).toBe("");
    expect(row(t)?.idle_since).toBe(3_000_000);
    expect(row(t)?.blocks_in_row).toBe(0);
    expect(t.db((s) => s.pendingMessages(["eng:A-1"]))[0]?.text).toBe("x");

    t.db((s) => s.setIdleSince(ID1, 7));
    await t.cli(["hook", "UserPromptSubmit"], t.worktree("A-1"), as(ID1), "{}");
    expect(row(t)?.idle_since).toBeNull();
  });

  type Repo = Awaited<ReturnType<typeof engineerRepo>>;
  // A-2 runs too, so three more fill the four slots.
  const fillers = ["3", "4", "5"];
  const full = (t: Repo) =>
    t.db((s) => {
      for (const n of fillers)
        insertOpen(s, extra(t, { session_id: `y${n}`, name: `eng:A-${n}`, card_id: `A-${n}` }));
    });
  // One free slot is enough: three Engineers run, which a limit of 2 would still refuse.
  const free = (t: Repo) => t.db((s) => s.recordSessionExit("y3", "stop"));
  // The worktree and its card branch both go: a worktree whose branch exists is made again.
  const dropWorktree = async (t: Repo) => {
    rmSync(t.worktree("A-1"), { recursive: true });
    await t.repo.git(["worktree", "prune"]);
    await t.repo.git(["branch", "-D", "devd/A-1"]);
  };
  const refusals: [
    string,
    boolean,
    string,
    (t: Repo) => void | Promise<void>,
    (t: Repo) => void,
  ][] = [
    ["gone, worktree missing", false, "missing", dropWorktree, (t) => mkdirSync(t.worktree("A-1"))],
    ["gone, no free slot", false, "Engineer", full, free],
  ];
  for (const [name, idle, _warning, refuse, restore] of refusals) {
    test(`${name}: nothing changes, the message stays pending and is delivered once it is possible`, async () => {
      const t = await engineerRepo();
      // The fixture's limit is 4 Engineers: a Max 20x plan on the fake probe's 8 cores and 32 GiB.
      t.db((s) => s.appendEvent("machine.plan", { plan: "max_20x", read_at: 1 }));
      await t.spawn("A-1");
      await t.spawn("A-2");
      if (idle) t.db((s) => s.setIdleSince(ID1, 5));
      else {
        t.runner.kill(ID1);
        t.db((s) => s.recordSessionExit(ID1, null));
      }
      await refuse(t);
      const before = row(t);
      const res = await t.detachedTell(["tell", "eng:A-1", "hi"]);
      expect(res.code).toBe(0);
      expect(res.err).toBe("");
      expect(res.launched).toHaveLength(0);
      await t.cli(["tick"]);
      expect(t.runner.stops).toEqual([]);
      expect(t.runner.resumes).toEqual([]);
      expect(row(t)).toEqual(before);
      expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);

      restore(t);
      await t.cli(["sessions"]);
      expect(t.runner.resumes).toHaveLength(0);
      await t.cli(["tick"]);
      expect(t.runner.resumes[0]?.spec.firstMessage).toContain("hi");
      expect(row(t)).toMatchObject({ status: "running", idle_since: null, auto_resumes: 1 });
    });
  }

  test("only the live row, or else the latest gone row, of an address is recovered", async () => {
    const t = await engineerRepo();
    t.db((s) => {
      for (const id of ["g1", "g2"]) {
        insertOpen(s, extra(t, { session_id: id, started_at: id === "g1" ? 1 : 2 }));
        s.recordSessionExit(id, null);
      }
    });
    t.db((s) =>
      s.saveCardText({
        card_id: LinearId.parse("A-1"),
        connection: "one",
        title: t.tracker.cards.get("A-1")?.title ?? "fixture",
        description: t.tracker.descriptions.get("A-1") ?? "",
        saved_at: 1,
      }),
    );
    const latestTell = await t.detachedTell(["tell", "eng:A-1", "hi"]);
    expect(latestTell.launched).toHaveLength(0);
    await t.cli(["tick"]);
    expect(t.runner.resumes.map((r) => r.session.sessionId)).toEqual(["g2"]);
    expect(row(t, "g1")?.status).toBe("gone");

    const u = await engineerRepo();
    u.db((s) => {
      for (const id of ["g1", "g2"]) {
        insertOpen(s, extra(u, { session_id: id, started_at: 1 }));
        s.recordSessionExit(id, null);
      }
    });
    await u.spawn("A-1");
    u.db((s) => s.setIdleSince(ID1, 5));
    const liveTell = await u.detachedTell(["tell", "eng:A-1", "hi"]);
    expect(liveTell.launched).toHaveLength(0);
    await u.cli(["tick"]);
    expect(u.runner.stops).toEqual([]);
    expect(u.runner.resumes).toEqual([]);
    expect(row(u, "g1")?.status).toBe("gone");
    expect(row(u, "g2")?.status).toBe("gone");
  });

  test("a stopped Engineer with a pending message stays gone through two ticks until devd resume", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
    t.db((s) =>
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: "eng:A-1",
        text: "hi",
      }),
    );
    const launched = t.runner.resumes.length;
    const rows = t.db((s) => s.listSessions().length);
    const attempts: (readonly string[])[] = [];
    for (let i = 0; i < 2; i++) {
      const { deps } = t.depsOf();
      const code = await main(["tick"], {
        ...deps,
        tick: {
          seams: {
            spawn: async (argv) => {
              attempts.push(argv);
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          },
        },
      });
      expect(code).toBe(0);
    }
    expect(attempts).toEqual([]);
    expect(t.runner.resumes).toHaveLength(launched);
    expect(t.db((s) => s.listSessions().length)).toBe(rows);
    expect(row(t)).toMatchObject({ status: "gone", exit_reason: "stop" });
    expect((await t.cli(["resume", "eng:A-1", "--message", "continue"])).code).toBe(0);
    expect(row(t)).toMatchObject({ status: "running" });
  });
});

test("idle engineer receives sequential pointers without resumes and waits for ack", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.db((s) => s.setIdleSince(ID1, 5));
  let typed = "";
  let arrivedDuringDelivery = false;
  const send = t.runner.sendKeys.bind(t.runner);
  t.runner.sendKeys = async (ref, keys) => {
    const result = await send(ref, keys);
    if (result.ok) {
      typed = keys === "Enter" ? "" : keys.text;
      if (keys !== "Enter" && !arrivedDuringDelivery) {
        arrivedDuringDelivery = true;
        t.db((s) =>
          s.addMessage({
            kind: "owner-line",
            type: "message",
            from: "owner",
            to: "eng:A-1",
            text: "waiting",
          }),
        );
      }
    }
    return result;
  };
  t.runner.pane = async () => ok(boxOf(typed));
  for (let i = 0; i < 5; i++) {
    expect((await t.detachedTell(["tell", "eng:A-1", `message ${i}`])).code).toBe(0);
    const id = t.db((s) => s.pendingMessages(["eng:A-1"]).at(-1)?.id);
    // The hourly limit and the spacing apply to every pointer of a pending message.
    t.clock.advance(3_601_000);
    expect((await t.cli(["tick"])).code).toBe(0);
    expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(i + 1 + (i > 0 ? 2 : 0));
    if (i === 0) {
      expect(arrivedDuringDelivery).toBe(true);
      // The newer message gets its own pointer once the spacing allows, and only one.
      t.clock.advance(301_000);
      await t.cli(["tick"]);
      await t.cli(["tick"]);
      expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(2);
      expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(2);
    }
    expect((await t.cli(["ack", String(id)], t.worktree("A-1"), as(ID1))).code).toBe(0);
    if (i === 0) {
      // The first message is acked, so its pointers do not hold the pointer of the waiting one.
      await t.cli(["tick"]);
      await t.cli(["tick"]);
      expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(3);
      const waiting = t.db((s) => s.pendingMessages(["eng:A-1"])[0]?.id);
      expect((await t.cli(["ack", String(waiting)], t.worktree("A-1"), as(ID1))).code).toBe(0);
    }
  }
  // The hour that passes misses the deadline of the stall blockers: only the TL is restarted.
  expect(t.db((s) => t.runner.stops.filter((id) => s.getSession(id)?.role !== "tl"))).toEqual([]);
  expect(t.runner.resumes).toEqual([]);
  expect(row(t)?.auto_resumes).toBe(0);
});

test("an unsubmitted draft blocks delivery until the pane clears", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.db((s) => s.setIdleSince(ID1, 5));
  let typed = "busy";
  const send = t.runner.sendKeys.bind(t.runner);
  t.runner.sendKeys = async (ref, keys) => {
    const result = await send(ref, keys);
    if (result.ok) typed = keys === "Enter" ? "" : keys.text;
    return result;
  };
  t.runner.pane = async () => ok(boxOf(typed));
  await t.detachedTell(["tell", "eng:A-1", "retry me"]);
  await t.cli(["tick"]);
  expect(t.runner.keysCalls).toEqual([]);
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);
  typed = "";
  t.runner.failKeys = "enter";
  await t.cli(["tick"]);
  expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(1);
  expect(t.db((s) => s.eventsOfKind("message.pointer-pushed"))).toHaveLength(0);
  t.runner.failKeys = null;
  const callsWithDraft = [...t.runner.keysCalls];
  await t.cli(["tick"]);
  expect(t.runner.keysCalls).toEqual(callsWithDraft);
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);
  expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(1);
  expect(t.db((s) => s.eventsOfKind("message.pointer-pushed"))).toHaveLength(0);
  typed = ""; // The user or terminal cleared the unsubmitted draft.
  await t.cli(["tick"]);
  expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(2);
  expect(t.db((s) => s.eventsOfKind("message.pointer-pushed"))).toHaveLength(1);
  expect(t.runner.resumes).toEqual([]);
});

test("a failed text send retries when the pane remains clear", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.db((s) => s.setIdleSince(ID1, 5));
  let typed = "";
  const send = t.runner.sendKeys.bind(t.runner);
  t.runner.sendKeys = async (ref, keys) => {
    const result = await send(ref, keys);
    if (result.ok) typed = keys === "Enter" ? "" : keys.text;
    return result;
  };
  t.runner.pane = async () => ok(boxOf(typed));
  await t.detachedTell(["tell", "eng:A-1", "retry after text failure"]);
  t.runner.failKeys = "text";
  await t.cli(["tick"]);
  expect(typed).toBe("");
  expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(0);
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);
  expect(t.db((s) => s.eventsOfKind("message.pointer-pushed"))).toHaveLength(0);
  t.runner.failKeys = null;
  await t.cli(["tick"]);
  expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(1);
  expect(t.db((s) => s.eventsOfKind("message.pointer-pushed"))).toHaveLength(1);
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);
  expect(t.runner.resumes).toEqual([]);
});

test("a stopped canonical TL holds automatic and manual engineer resumes until its own resume", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.db((s) => {
    insertOpen(
      s,
      extra(t, {
        session_id: "tl-old",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        started_at: 1,
      }),
    );
    s.recordSessionExit("tl-old", null);
    insertOpen(
      s,
      extra(t, {
        session_id: "tl-stop",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        started_at: 2,
      }),
    );
    s.recordSessionExit("tl-stop", "stop");
    s.setIdleSince(ID1, 5);
  });
  await t.detachedTell(["tell", "eng:A-1", "held message"]);
  await t.cli(["tick"]);
  expect(t.runner.keysCalls).toEqual([]);
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);
  t.runner.kill(ID1);
  t.db((s) => s.recordSessionExit(ID1, null));
  await t.cli(["tick"]);
  expect(t.runner.resumes).toHaveLength(0);
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);
  const held = await t.cli(["resume", "eng:A-1", "--message", "continue"]);
  expect(held.code).toBe(1);
  expect(held.err).toContain("project p1 is stopped");
  expect(t.runner.resumes).toHaveLength(0);
  expect((await t.cli(["resume", "tl:p1"])).code).toBe(0);
  expect((await t.cli(["resume", "eng:A-1", "--message", "continue"])).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(2);
});

test("a newer canonical TL without a stop releases the delivery hold", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.db((s) => {
    insertOpen(
      s,
      extra(t, {
        session_id: "tl-stop",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        started_at: 1,
      }),
    );
    s.recordSessionExit("tl-stop", "stop");
    insertOpen(
      s,
      extra(t, {
        session_id: "tl-active",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        started_at: 2,
      }),
    );
    s.recordSessionExit("tl-active", "done");
    s.setIdleSince(ID1, 5);
  });
  let typed = "";
  const send = t.runner.sendKeys.bind(t.runner);
  t.runner.sendKeys = async (ref, keys) => {
    const result = await send(ref, keys);
    if (result.ok) typed = keys === "Enter" ? "" : keys.text;
    return result;
  };
  t.runner.pane = async () => ok(boxOf(typed));
  await t.detachedTell(["tell", "eng:A-1", "deliver"]);
  await t.cli(["tick"]);
  expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(1);
});

test("resuming the stopped TL releases the pending engineer message", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.db((s) => {
    insertOpen(
      s,
      extra(t, { session_id: "tl-stop", name: "tl:p1", role: "tl", card_id: null, project: "p1" }),
    );
    s.recordSessionExit("tl-stop", "stop");
    s.setIdleSince(ID1, 5);
  });
  let typed = "";
  const send = t.runner.sendKeys.bind(t.runner);
  t.runner.sendKeys = async (ref, keys) => {
    const result = await send(ref, keys);
    if (result.ok) typed = keys === "Enter" ? "" : keys.text;
    return result;
  };
  t.runner.pane = async () => ok(boxOf(typed));
  await t.detachedTell(["tell", "eng:A-1", "pending"]);
  await t.cli(["tick"]);
  expect(t.runner.keysCalls).toEqual([]);
  expect((await t.cli(["resume", "tl:p1"])).code).toBe(0);
  await t.cli(["tick"]);
  expect(t.runner.keysCalls.filter((k) => k === "Enter")).toHaveLength(1);
});

test("a stopped TL does not prevent settlement of a done engineer's messages", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.runner.kill(ID1);
  t.db((s) => {
    s.recordSessionExit(ID1, null);
    s.appendEvent("card.done", { card: "A-1" });
    s.upsertTrackerCard({
      connection: "one",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      state_name: "Done",
      url: "u",
      refreshed_at: 2,
    });
    insertOpen(
      s,
      extra(t, { session_id: "tl-stop", name: "tl:p1", role: "tl", card_id: null, project: "p1" }),
    );
    s.recordSessionExit("tl-stop", "stop");
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:A-1",
      text: "finished",
    });
  });
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(1);
  await t.cli(["tick"]);
  expect(t.db((s) => s.pendingMessages(["eng:A-1"]))).toHaveLength(0);
  expect(t.runner.resumes).toHaveLength(0);
});
