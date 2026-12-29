import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { err } from "../../../src/core/result.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { BYPASS_BUSY, boxOf, EMPTY, SPINNER } from "../../helpers/pane-fixtures.ts";
import { withDeadline } from "../../helpers/race.ts";

test("tick coordinates pending requests, held work and scripted delegation", async () => {
  const t = await engineerRepo();
  // An install with a tech lead: a blocker is held by `tl:p1` first.
  const cfg = join(t.repo.home, ".devd", "config.json");
  writeFileSync(
    cfg,
    JSON.stringify({
      ...z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(cfg, "utf8"))),
      machines: { hq: { slots: 4 } },
    }),
  );
  await t.spawn("A-1");
  expect((await t.cli(["spawn", "em"])).code).toBe(0);
  expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
  await t.runner.drain();
  const sessions = t.db((s) => s.listSessions());
  const em = sessions.find((s) => s.role === "em");
  const tl = sessions.find((s) => s.role === "tl");
  if (!em || !tl) throw new Error("expected manager and team lead");
  // Each running session has a pane, so a tick does not take it for an ended process.
  // The Engineer's pane shows a tool line, so the audit does not call it a stall.
  for (const row of sessions)
    t.runner.panes.set(row.session_id, row.role === "engineer" ? BYPASS_BUSY : SPINNER);
  // A pane that never changes is a stall, so the Engineer's pane changes before each tick.
  let frame = 0;
  const moveEngineerPane = () => {
    for (const row of sessions)
      if (row.role === "engineer")
        t.runner.panes.set(row.session_id, `${BYPASS_BUSY}\nframe ${++frame}`);
  };
  const as = (id: string) => ({
    DEVD_SESSION_ID: id,
    DEVD_SESSION_SECRET: t.runner.secretOf(id),
  });
  const tell = async (to: string, text: string, caller?: string, held = false) => {
    const r = await t.cli(["tell", to, text], t.repo.dir, caller ? as(caller) : {});
    // A message to a session stopped on purpose is stored, and the send says it is not delivered.
    expect(r.code).toBe(held ? 1 : 0);
    return r;
  };
  const tick = async () => expect((await t.cli(["tick"])).code).toBe(0);
  const rows = (address: string) => t.db((s) => s.messagesOf([address]));
  const textKeys = () => t.runner.keysCalls.filter((k) => typeof k === "object");
  const ack = async (id: string, ids: number[]) => {
    expect(ids.length).toBeGreaterThan(0);
    expect((await t.cli(["ack", ...ids.map(String)], t.repo.dir, as(id))).code).toBe(0);
  };
  const inbox = async (id: string) => {
    const r = await t.cli(["inbox", "--json", "--peek"], t.repo.dir, as(id));
    expect(r.code).toBe(0);
    return z
      .object({ messages: z.array(z.object({ id: z.number(), text: z.string() })) })
      .parse(JSON.parse(r.out)).messages;
  };

  // Model a prompt box without a terminal. Record successful submissions separately
  // from failed attempts, and permit a deterministic in-flight arrival below.
  const send = t.runner.sendKeys.bind(t.runner);
  const submitted: string[] = [];
  let draft = "";
  let fail = false;
  let pause: (() => Promise<void>) | undefined;
  t.runner.sendKeys = async (ref, keys) => {
    if (typeof keys === "object") {
      if (pause) await pause();
      if (fail) return err({ kind: "keys-failed", detail: "scripted failure" });
      draft = keys.text;
      t.runner.panes.set(ref.sessionId, boxOf(draft));
    } else if (keys === "Enter") {
      submitted.push(draft);
      draft = "";
      t.runner.panes.set(ref.sessionId, EMPTY);
    }
    return send(ref, keys);
  };
  t.db((s) => s.setIdleSince(tl.session_id, t.clock.now()));
  t.runner.panes.set(tl.session_id, SPINNER);
  await tell("tl:p1", "request alpha", em.session_id);
  await tell("tl:p1", "request beta", em.session_id);
  const requests = rows("tl:p1").filter((m) => m.text.startsWith("request "));
  expect(requests.map((m) => m.text)).toEqual(["request alpha", "request beta"]);
  expect(new Set(requests.map((m) => m.id)).size).toBe(2);
  const [firstRequest, secondRequest] = requests;
  if (!firstRequest || !secondRequest) throw new Error("missing requests");
  expect(
    (await inbox(tl.session_id)).filter((m) => m.text.startsWith("request ")).map((m) => m.id),
  ).toEqual(requests.map((m) => m.id));
  expect(textKeys()).toHaveLength(0);
  const stopHook = await t.cli(
    ["hook", "Stop"],
    t.repo.dir,
    as(tl.session_id),
    JSON.stringify({ stop_hook_active: false }),
  );
  expect(stopHook).toMatchObject({ code: 0, out: "" });
  expect(t.db((s) => s.getSession(tl.session_id))?.idle_since).not.toBeNull();
  const promptHook = await t.cli(["hook", "UserPromptSubmit"], t.repo.dir, as(tl.session_id), "{}");
  // The prompt hook lists both pending requests and acks none.
  expect(promptHook.code).toBe(0);
  expect(promptHook.out).toContain("request ");
  expect(t.db((s) => s.getSession(tl.session_id))?.idle_since).toBeNull();
  expect(textKeys()).toHaveLength(0);
  await tick();
  expect(textKeys()).toHaveLength(0);
  t.runner.panes.set(tl.session_id, EMPTY);
  expect(
    (
      await t.cli(
        ["hook", "Stop"],
        t.repo.dir,
        as(tl.session_id),
        JSON.stringify({ stop_hook_active: false }),
      )
    ).code,
  ).toBe(0);
  await tick();
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toContain(`new messages ${requests[0]?.id}`);
  await tick();
  expect(submitted).toHaveLength(1);
  expect(rows("tl:p1").filter((m) => m.text.startsWith("request "))).toHaveLength(2);
  await ack(tl.session_id, [firstRequest.id]);
  // The first request is acked, so its pointer does not hold the pointer of the second.
  await tick();
  await tick();
  expect(submitted).toHaveLength(2);
  expect(submitted[1]).toContain(`${secondRequest.id}`);
  expect(submitted[1]).toContain(`from ${em.name}`);
  await ack(tl.session_id, [secondRequest.id]);

  // A failed delivery stays pending for a later tick.
  await tell("tl:p1", "retry request", em.session_id);
  expect(submitted).toHaveLength(2);
  fail = true;
  const failedTick = await t.cli(["tick"]);
  expect(failedTick.code).toBe(0);
  expect(failedTick.err).toContain("scripted failure");
  expect(submitted).toHaveLength(2);
  expect(t.db((s) => s.eventsOfKind("message.pointer-pushed")).map((e) => e.data.message)).toEqual([
    firstRequest.id,
    secondRequest.id,
  ]);
  expect(rows("tl:p1").some((m) => m.text === "retry request")).toBe(true);
  fail = false;
  await tick();
  expect(submitted).toHaveLength(3);
  const retry = rows("tl:p1").find((m) => m.text === "retry request");
  if (!retry) throw new Error("missing retry request");
  await ack(tl.session_id, [retry.id]);

  // The second request arrives while the first notification is being sent.
  let entered!: () => void;
  let release!: () => void;
  const atSend = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await tell("tl:p1", "race first", em.session_id);
  const snapshot = (await inbox(tl.session_id)).map((m) => m.id);
  expect(snapshot).toHaveLength(1);
  pause = async () => {
    entered();
    await released;
  };
  t.clock.advance(301_000);
  moveEngineerPane();
  const passing = t.cli(["tick"]);
  try {
    await withDeadline("delivery reached", atSend, 1000);
    await withDeadline("concurrent tell", tell("tl:p1", "race second", em.session_id), 1000);
  } finally {
    pause = undefined;
    release();
    await withDeadline("tick finished", passing, 1000);
  }
  expect(
    rows("tl:p1")
      .filter((m) => m.text.startsWith("race "))
      .map((m) => m.text),
  ).toEqual(["race first", "race second"]);
  expect(submitted).toHaveLength(4);
  expect(submitted[3]).toContain(`${snapshot[0]}`);
  // The next pointer names the older message again; the arrival waits its turn.
  t.clock.advance(3_601_000);
  moveEngineerPane();
  await tick();
  expect(submitted).toHaveLength(5);
  expect(submitted[4]).toContain(`${snapshot[0]}`);
  await ack(tl.session_id, snapshot);
  const remaining = await inbox(tl.session_id);
  // The Engineer made no progress for the hour that the clock moved: one stall blocker opened.
  expect(remaining.map((m) => m.text.split("\n")[0] ?? "")).toEqual([
    "race second",
    "blocker 1 on A-1 (project p1): stall",
  ]);
  t.clock.advance(301_000);
  moveEngineerPane();
  await tick();
  expect(submitted).toHaveLength(6);
  expect(submitted[5]).toContain(`${remaining[0]?.id}`);
  await tick();
  expect(submitted).toHaveLength(6);
  await tick();
  expect(submitted).toHaveLength(6);
  await ack(
    tl.session_id,
    remaining.map((m) => m.id),
  );

  // An ordinary message cannot revive an engineer stopped pending a decision.
  expect(
    (
      await t.cli(
        ["stop", "eng:A-1", "--reason", "scripted coordination stop"],
        t.repo.dir,
        as(tl.session_id),
      )
    ).code,
  ).toBe(0);
  expect(t.db((s) => s.eventsOfKind("session.exit")).at(-1)?.data).toMatchObject({
    session: ID1,
    reason: "tl:p1",
  });
  // The Engineer was stopped on purpose, so devd will not resume it: the ask is stored and says so.
  expect((await t.cli(["ask", "eng:A-1", "Stop work until approved"])).code).toBe(1);
  await tell("eng:A-1", "ordinary update", tl.session_id, true);
  const resumes = t.runner.resumes.length;
  const beforeStopped = submitted.length;
  await tick();
  expect((await t.cli(["sessions"])).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(resumes);
  // The stall blocker opened an hour earlier, after the Engineer made no progress for 60 minutes,
  // and no second one opens. The update itself wakes no one.
  expect(submitted).toHaveLength(beforeStopped);
  expect(
    rows("tl:p1").filter((m) => m.text.includes("no session progress for 60 minutes")),
  ).toHaveLength(1);
  expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "stop" });

  // A bad identity supplies no verified authority, so the resume is refused.
  expect(
    (
      await t.cli(["resume", "eng:A-1", "--message", "continue"], t.repo.dir, {
        DEVD_SESSION_ID: "unknown",
        DEVD_SESSION_SECRET: "wrong",
      })
    ).code,
  ).not.toBe(0);
  expect(t.runner.resumes).toHaveLength(resumes);
  expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "stop" });
  await tell("eng:A-1", "perform routine work", tl.session_id, true);
  t.runner.onResume.engineer = [{ kind: "devd", argv: ["tell", "tl:p1", "routine work complete"] }];
  expect(
    (
      await t.cli(
        ["resume", "eng:A-1", "--message", "Approved; continue"],
        t.repo.dir,
        as(tl.session_id),
      )
    ).code,
  ).toBe(0);
  const prompt = t.runner.resumes.at(-1)?.spec.firstMessage ?? "";
  expect(prompt).toContain("verified");
  expect(prompt).toContain("Approved; continue");
  expect(prompt).toContain(`verified caller ${tl.session_id}`);
  expect(t.db((s) => s.getSession(ID1))?.status).toBe("running");
  expect((await inbox(ID1)).some((m) => m.text === "ordinary update")).toBe(true);
  await t.runner.drain();
  const report = rows("tl:p1").filter((m) => m.text === "routine work complete");
  expect(report).toHaveLength(1);
  expect(report[0]).toMatchObject({ from_addr: ID1, to_addr: "tl:p1" });
  expect(
    t.runner.calls
      .filter((c) => c.argv[0] === "tell" && c.argv[2] === "routine work complete")
      .map((c) => c.code),
  ).toEqual([0]);
  expect(
    (await t.cli(["ask", "em", "routine work reported"], t.repo.dir, as(tl.session_id))).code,
  ).toBe(0);
  expect(rows("em").filter((m) => m.text === "routine work reported")).toHaveLength(1);
  const tlPending = await inbox(tl.session_id);
  await ack(
    tl.session_id,
    tlPending.map((m) => m.id),
  );
  const emPending = await inbox(em.session_id);
  await ack(
    em.session_id,
    emPending.map((m) => m.id),
  );
  expect(await inbox(tl.session_id)).toEqual([]);
  expect(await inbox(em.session_id)).toEqual([]);
  const notices = t.db((s) => s.eventsOfKind("tick.notice").length);
  await tick();
  expect(t.db((s) => s.eventsOfKind("tick.notice").length)).toBe(notices);
});
