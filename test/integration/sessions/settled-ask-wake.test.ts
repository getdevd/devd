import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

/** A config with `machines` has no stand-in lead: the manager reads only its own addresses. */
const withMachines = (t: { repo: { home: string } }) => {
  const path = join(t.repo.home, ".devd", "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...cfg, machines: { hq: { slots: 4 } } }));
};

type T = Awaited<ReturnType<typeof engineerRepo>>;

const SEC = 1000;
/** The audit's own wakes are not what these tests look at. */
const notAudit = (text: string) => !text.includes("devd audit:");
const unreadIds = (t: T) =>
  t
    .db((s) => s.unreadAfterWake(Infinity))
    .filter((u) => notAudit(u.message.text))
    .map((u) => u.message.id);
const ago = (t: T, seconds: number) => t.clock.advance(seconds * SEC);
const quiet = (t: T, quiet_s: number) => {
  t.runner.paneReading = { quiet_s, tool_running: false };
};

async function liveSession(role: "tl" | "em" = "tl") {
  const t = await engineerRepo();
  withMachines(t);
  const args = role === "tl" ? ["spawn", "tl", "--project", "p1"] : ["spawn", "em"];
  expect((await t.cli(args)).code).toBe(0);
  await t.runner.drain();
  // The spawned session has a pane, so a poll does not take it for an ended process.
  for (const row of t.db((x) => x.listSessions())) t.runner.panes.set(row.session_id, "live");
  const name = role === "tl" ? "tl:p1" : "em";
  // Poll stores its ready-card tells once; clear them and the spawn's so only the test's own decide.
  await t.cli(["poll"]);
  const pending = t.db((x) => x.pendingMessages([name])).map((m) => m.id);
  t.db((x) => x.ackMessages(pending, [name]));
  return t;
}
const liveTl = () => liveSession("tl");

const send = (t: T, type: "ask" | "message", from: string, to: string, text: string) =>
  t.db((s) => s.addMessage({ kind: "session-tell", type, from, to, text }));
/** An ask from `eng:A-1` to `tl:p1`, then the automatic reply. */
const settledAsk = (t: T) => {
  const id = send(t, "ask", "eng:A-1", "tl:p1", "which branch?");
  send(t, "message", "auto:tl:p1", "eng:A-1", "use main");
  return id;
};

describe("devd poll leaves an ask that an automatic reply settled alone", () => {
  test("a live TL whose only pending message is a settled ask is not woken", async () => {
    const t = await liveTl();
    settledAsk(t);
    ago(t, 600);
    quiet(t, 600);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
  });

  test("a settled ask and a plain message wake once; the wake names only the plain one", async () => {
    const t = await liveTl();
    const ask = settledAsk(t);
    ago(t, 1800);
    const plain = send(t, "message", "owner", "tl:p1", "plain note");
    ago(t, 120);
    quiet(t, 1800);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    ago(t, 180);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    const text = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(text).toContain("which branch?");
    expect(text).toContain("plain note");
    expect(text).not.toContain("use main");
    // The resume text carries the message and acks it with the wake.
    expect(unreadIds(t)).toEqual([]);
    expect(t.db((s) => s.getMessage(plain)?.acked_at)).not.toBeNull();
    expect(ask).toBeLessThan(plain);
  });

  test("an ask sent after the auto-reply is not settled and wakes the TL", async () => {
    const t = await liveTl();
    settledAsk(t);
    send(t, "ask", "eng:A-1", "tl:p1", "and another?");
    ago(t, 300);
    quiet(t, 300);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
  });

  test("an ask to the session id is not settled", async () => {
    const t = await liveTl();
    const id = t.db((s) => s.listSessions())[0]?.session_id ?? "";
    send(t, "ask", "eng:A-1", id, "direct?");
    send(t, "message", "auto:tl:p1", "eng:A-1", "use main");
    ago(t, 300);
    quiet(t, 300);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
  });

  test("an auto-reply to another address does not settle the ask", async () => {
    const t = await liveTl();
    send(t, "ask", "eng:A-1", "tl:p1", "which branch?");
    send(t, "message", "auto:tl:p1", "eng:B-2", "use main");
    ago(t, 300);
    quiet(t, 300);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
  });

  test("a TL with idle_since set and only a settled ask is not resumed; with a plain message it is not resumed either", async () => {
    const t = await liveTl();
    const id = t.db((s) => s.listSessions())[0]?.session_id ?? "";
    t.db((s) => s.setIdleSince(id, 5));
    settledAsk(t);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    send(t, "message", "owner", "tl:p1", "plain note");
    await t.cli(["poll"]);
    // An idle TL with no wait is not resumed; typing is covered in poll-backstop.test.ts.
    expect(t.runner.resumes).toEqual([]);
  });

  test("a live EM with a settled ask is not woken; with an unanswered ask 6 min old it is", async () => {
    const t = await liveSession("em");
    send(t, "ask", "tl:p1", "em", "ok to merge?");
    send(t, "message", "auto:em", "tl:p1", "yes");
    ago(t, 600);
    quiet(t, 600);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    send(t, "ask", "tl:p2", "em", "second ask");
    ago(t, 360);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    const text = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(text).toContain("ok to merge?");
    expect(text).toContain("second ask");
  });

  test("a gone TL that ended done resumes only for a message that is not settled", async () => {
    const t = await liveTl();
    const id = t.db((s) => s.listSessions())[0]?.session_id ?? "";
    t.runner.kill(id);
    t.db((s) => s.recordSessionExit(id, "done"));
    settledAsk(t);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    send(t, "message", "owner", "tl:p1", "plain note");
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    const text = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(text).toContain("which branch?");
    expect(text).toContain("plain note");
  });

  test("a gone TL with no exit reason and only a settled ask gets the crash resume, then the crash tell", async () => {
    const t = await liveTl();
    const id = t.db((s) => s.listSessions())[0]?.session_id ?? "";
    t.runner.kill(id);
    t.db((s) => s.recordSessionExit(id, null));
    settledAsk(t);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.resumes[0]?.spec.firstMessage).not.toContain("which branch?");
    expect(t.db((s) => s.crashResumes(id))).toBe(1);
    t.runner.kill(id);
    t.db((s) => s.recordSessionExit(id, null));
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    const tells = t
      .db((s) => s.messagesOf(["em"]))
      .filter((m) => m.text.includes("ended with no reason"));
    expect(tells).toHaveLength(1);
  });

  test("three asks around one auto-reply: only the third wakes, and the wake names only it", async () => {
    const t = await liveTl();
    send(t, "ask", "eng:A-1", "tl:p1", "first?");
    send(t, "ask", "eng:A-1", "tl:p1", "second?");
    send(t, "message", "auto:tl:p1", "eng:A-1", "use main");
    ago(t, 600);
    quiet(t, 600);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    const third = send(t, "ask", "eng:A-1", "tl:p1", "third?");
    ago(t, 300);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    const text = t.runner.resumes[0]?.spec.firstMessage ?? "";
    for (const w of ["first?", "second?", "third?"]) expect(text).toContain(w);
    expect(unreadIds(t)).toEqual([]);
    expect(t.db((s) => s.getMessage(third)?.acked_at)).not.toBeNull();
  });

  test("a plain message sent before the auto-reply is not settled", async () => {
    const t = await liveTl();
    const plain = send(t, "message", "eng:A-1", "tl:p1", "fyi");
    send(t, "message", "auto:tl:p1", "eng:A-1", "use main");
    ago(t, 300);
    quiet(t, 300);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(unreadIds(t)).toEqual([]);
    expect(t.db((s) => s.getMessage(plain)?.acked_at)).not.toBeNull();
  });

  test("the asker acking the auto-reply leaves the ask settled", async () => {
    const t = await liveTl();
    settledAsk(t);
    const reply = t.db((s) => s.pendingMessages(["eng:A-1"])).map((m) => m.id);
    t.db((s) => s.ackMessages(reply, ["eng:A-1"]));
    ago(t, 600);
    quiet(t, 600);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
  });

  test("an Engineer's ask with the settled shape still wakes the Engineer with the same text", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.runner.drain();
    const pending = t.db((x) => x.pendingMessages(["eng:A-1"])).map((m) => m.id);
    t.db((x) => x.ackMessages(pending, ["eng:A-1"]));
    send(t, "ask", "tl:p1", "eng:A-1", "status?");
    send(t, "message", "auto:eng:A-1", "tl:p1", "fine");
    ago(t, 300);
    quiet(t, 300);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain("status?");
  });

  test("devd inbox as the TL lists the settled ask", async () => {
    const t = await liveTl();
    const id = settledAsk(t);
    const tl = t.db((s) => s.listSessions())[0]?.session_id ?? "";
    const res = await t.cli(["inbox", "--json"], undefined, {
      DEVD_SESSION_SECRET: t.runner.secretOf(tl),
      DEVD_SESSION_ID: tl,
    });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out).messages.map((m: { id: number }) => m.id)).toContain(id);
  });
});

describe("a wake that resumes the session acks what it carries", () => {
  const roles: ("tl" | "em")[] = ["tl", "em"];
  /** The tells that devd poll stored for the owner, by count. */
  const tellCount = (t: T) =>
    t.db((s) => s.messagesOf(["owner"])).filter((m) => m.from_addr === "poll").length;
  for (const role of roles) {
    test(`${role}: the woken ask and message are acked, so no unread tell follows`, async () => {
      const t = await liveSession(role);
      const name = role === "tl" ? "tl:p1" : "em";
      const ask = send(t, "ask", "eng:A-1", name, "which branch?");
      const plain = send(t, "message", "owner", name, "plain note");
      ago(t, 300);
      quiet(t, 300);
      await t.cli(["poll"]);
      expect(t.runner.resumes).toHaveLength(1);
      const text = t.runner.resumes[0]?.spec.firstMessage ?? "";
      expect(text).toContain("which branch?");
      expect(text).toContain("plain note");
      expect(t.db((s) => s.getMessage(ask)?.acked_at)).not.toBeNull();
      expect(t.db((s) => s.getMessage(plain)?.acked_at)).not.toBeNull();
      const before = tellCount(t);
      ago(t, 600);
      await t.cli(["poll"]);
      expect(unreadIds(t)).toEqual([]);
      expect(tellCount(t)).toBe(before);
    });
  }
});
