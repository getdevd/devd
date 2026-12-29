import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExitReason, type NewSession } from "../../../src/core/store.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";

/** A config with `machines` has no stand-in lead: the manager reads only its own addresses. */
const withMachines = (t: { repo: { home: string } }) => {
  const path = join(t.repo.home, ".devd", "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...cfg, machines: { hq: { slots: 4 } } }));
};

const DEFAULT = "You were stopped and are now resumed. Continue where you stopped.";
const TICK_RESUME = "devd tick resumed you after the process ended. Continue where you stopped.";

type T = Awaited<ReturnType<typeof engineerRepo>>;

/** Engineer A-1 of project p1, spawned and with its worktree config written. */
async function spawned() {
  const t = await engineerRepo();
  const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1"]);
  if (res.code !== 0) throw new Error(res.err);
  await t.runner.drain();
  t.repo.config({}, t.worktree("A-1"));
  return t;
}

const row = (t: T, id = ID1) => t.db((s) => s.getSession(id));
const events = (t: T, kind: string) => t.db((s) => s.listEvents()).filter((e) => e.kind === kind);
const told = (t: T, to: string) => t.db((s) => s.messagesOf([to]));
const polls = async (t: T, n: number) => {
  for (let i = 0; i < n; i++) await t.cli(["poll"]);
};

function extra(t: T, over: Partial<NewSession>): NewSession {
  return {
    session_id: "x",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "x",
    cwd: t.repo.dir,
    status: "running",
    started_at: 1,
    ...over,
  };
}

describe("devd poll recovers a dead session", () => {
  test("an Engineer's crash is resumed once by tick; poll tells nobody of a second", async () => {
    const t = await spawned();
    t.runner.kill(ID1);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    const [message, facts, ...extra] = (t.runner.resumes[0]?.spec.firstMessage ?? "").split(
      "\n\nContinuation facts:\n",
    );
    expect(message).toBe(TICK_RESUME);
    expect(extra).toEqual([]);
    expect(facts).toContain("Review: unknown; run devd review --card A-1");
    expect(events(t, "session.auto-resume").map((e) => e.data.cause)).toEqual(["crash"]);
    expect(events(t, "tick.act").filter((e) => e.data.action === "resume")).toHaveLength(1);
    expect(row(t)?.status).toBe("running");
    await polls(t, 2);
    expect(t.runner.resumes).toHaveLength(1);

    t.runner.kill(ID1);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(told(t, "tl:p1").filter((m) => m.text.includes("a second time"))).toEqual([]);
    expect(events(t, "session.crash-told")).toEqual([]);
    expect(row(t)).toMatchObject({ status: "gone", exit_reason: null });
  });

  test("an Engineer with no project is left alone by poll", async () => {
    const t = await engineerRepo();
    t.db((s) => {
      s.insertSession(extra(t, { session_id: "old" }));
      s.recordAutoResume("old", "crash");
      s.recordSessionExit("old", null);
    });
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    expect(told(t, "em").filter((m) => m.text.includes("a second time"))).toEqual([]);
  });

  test("a TL is resumed once, then the owner is told", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Done", "Greet the user", "x");
    t.tracker.put("A-2", "Done", "Wave at the user", "x");
    expect((await t.cli(["spawn", "tl", "--project", "p1", "--prompt", "plan"])).code).toBe(0);
    await t.runner.drain();
    t.runner.kill(ID1);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    t.runner.kill(ID1);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(told(t, "em").filter((m) => m.text.includes("tl:p1"))).toHaveLength(1);
  });

  test("a card that is done, or an exit with a reason, needs nothing", async () => {
    const t = await spawned();
    t.db((s) => s.appendEvent("card.done", { card: "A-1" }));
    t.runner.kill(ID1);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    expect(events(t, "session.crash-told")).toEqual([]);

    for (const reason of ["stop", "done"]) {
      const u = await spawned();
      u.db((s) => s.recordSessionExit(ID1, ExitReason.parse(reason)));
      await u.cli(["poll"]);
      expect(u.runner.resumes).toEqual([]);
      expect(events(u, "session.crash-told")).toEqual([]);
    }
  });

  test("a running row of the same name blocks the resume of a gone one", async () => {
    const t = await engineerRepo();
    t.db((s) => {
      s.insertSession(extra(t, { session_id: "old" }));
      s.recordSessionExit("old", null);
      s.insertSession(extra(t, { session_id: "new" }));
    });
    await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    expect(row(t, "new")?.status).toBe("running");
  });

  test("a TL refused for a second TL is retried when the slot frees", async () => {
    const t = await engineerRepo();
    t.db((s) => {
      s.insertSession(
        extra(t, { session_id: "tl1", name: "tl:p1", role: "tl", card_id: null, project: "p1" }),
      );
      s.recordSessionExit("tl1", null);
      s.insertSession(
        extra(t, { session_id: "tl2", name: "tl:p1b", role: "tl", card_id: null, project: "p1" }),
      );
    });
    const res = await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    expect(res.err).toContain("a TL already runs for project p1");
    // Resume prints the old detail alone, without the code or the Valid and Next parts.
    expect(res.err).not.toContain("Valid:");
    expect(res.code).toBe(0);
    expect(t.db((s) => s.crashResumes("tl1"))).toBe(0);
    expect(events(t, "session.crash-told")).toEqual([]);
    t.db((s) => s.recordSessionExit("tl2", ExitReason.parse("stop")));
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    await t.cli(["poll"]);
    expect(events(t, "session.crash-told")).toEqual([]);
  });

  test("an Engineer with 3 message resumes still gets its crash resume", async () => {
    const t = await spawned();
    t.db((s) => {
      for (let i = 0; i < 3; i++) s.recordAutoResume(ID1, "message");
    });
    t.runner.kill(ID1);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(row(t)).toMatchObject({ status: "running", auto_resumes: 4 });
  });

  test("a pending message still resumes a dead session with the message", async () => {
    const t = await spawned();
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, null));
    t.db((s) =>
      s.addMessage({
        kind: "session-tell",
        type: "message",
        from: "em",
        to: "eng:A-1",
        text: "use blue",
      }),
    );
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(t.runner.resumes[0]?.spec.firstMessage).toContain("use blue");
    expect(events(t, "session.auto-resume").map((e) => e.data.cause)).toEqual(["message"]);
  });

  test("without claude_model poll says sessions were not checked and still exits as before", async () => {
    const t = await engineerRepo();
    const home = join(t.repo.home, ".devd", "config.json");
    const cfg = JSON.parse(await Bun.file(home).text());
    delete cfg.claude_model;
    await Bun.write(home, JSON.stringify(cfg));
    const res = await t.cli(["poll"]);
    expect(res.code).toBe(0);
    expect(res.err).toContain("sessions not checked");
  });

  test("with no projects poll prints so and leaves an Engineer crash to tick", async () => {
    const t = await spawned();
    const home = join(t.repo.home, ".devd", "config.json");
    const cfg = JSON.parse(await Bun.file(home).text());
    cfg.projects = {};
    await Bun.write(home, JSON.stringify(cfg));
    t.runner.kill(ID1);
    const res = await t.cli(["poll"]);
    expect(res.out).toBe("no projects to poll\n");
    expect(t.runner.resumes).toEqual([]);
  });
  const stopped: ReadonlyArray<{ role: "tl" | "em"; address: string }> = [
    { role: "tl", address: "tl:px" },
    { role: "em", address: "em" },
  ];
  test.each(stopped)(
    "a $role stopped at wall-time comes back for a message, as a message resume",
    async ({ role, address }) => {
      const t = await engineerRepo();
      withMachines(t);
      t.db((s) => {
        s.insertSession(
          extra(t, {
            session_id: "w1",
            name: address,
            role,
            card_id: null,
            project: role === "tl" ? "px" : null,
          }),
        );
        s.recordSessionExit("w1", ExitReason.parse("wall-time"));
      });
      await t.cli(["poll"]);
      expect(t.runner.resumes).toEqual([]);
      expect(events(t, "session.crash-told")).toEqual([]);
      expect(row(t, "w1")?.status).toBe("gone");

      t.db((s) =>
        s.addMessage({
          kind: "owner-line",
          type: "message",
          from: "owner",
          to: address,
          text: "carry on",
        }),
      );
      await t.cli(["poll"]);
      expect(t.runner.resumes).toHaveLength(1);
      expect(t.runner.resumes[0]?.spec.firstMessage).toContain("carry on");
      expect(events(t, "session.auto-resume").map((e) => e.data.cause)).toEqual(["message"]);
      expect(t.db((s) => s.crashResumes("w1"))).toBe(0);
      expect(row(t, "w1")?.status).toBe("running");

      // The message resume left the crash allowance whole: one crash resume, then a tell.
      t.db((s) => {
        const ids = s.pendingMessages([address, "w1"]).map((m) => m.id);
        s.ackMessages(ids, [address, "w1"]);
      });
      t.runner.kill("w1");
      await t.cli(["poll"]);
      expect(t.runner.resumes).toHaveLength(2);
      expect(t.runner.resumes[1]?.spec.firstMessage).toBe(DEFAULT);
      expect(events(t, "session.auto-resume").map((e) => e.data.cause)).toEqual([
        "message",
        "crash",
      ]);
      t.runner.kill("w1");
      await t.cli(["poll"]);
      expect(t.runner.resumes).toHaveLength(2);
      expect(events(t, "session.crash-told")).toHaveLength(1);
      expect(row(t, "w1")?.status).toBe("gone");
    },
  );

  test("an Engineer with 3 message resumes and a stop exit is not resumed", async () => {
    const t = await engineerRepo();
    t.db((s) => {
      s.insertSession(extra(t, { session_id: "w1", name: "eng:EX-1", card_id: "EX-1" }));
      for (let i = 0; i < 3; i++) s.recordAutoResume("w1", "message");
      s.recordSessionExit("w1", ExitReason.parse("stop"));
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: "eng:EX-1",
        text: "carry on",
      });
    });
    const res = await t.cli(["poll"]);
    expect(t.runner.resumes).toEqual([]);
    expect(res.err).not.toContain("resumed automatically");
  });

  test("a TL with 3 message resumes and a wall-time exit is resumed once the gap has passed", async () => {
    const t = await engineerRepo();
    t.db((s) => {
      s.insertSession(
        extra(t, { session_id: "w1", name: "tl:px", role: "tl", card_id: null, project: "px" }),
      );
      for (let i = 0; i < 3; i++) s.recordAutoResume("w1", "message");
      s.recordSessionExit("w1", ExitReason.parse("wall-time"));
      s.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: "tl:px",
        text: "carry on",
      });
    });
    t.clock.advance(5 * 60_000);
    const res = await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(res.err).not.toContain("resumed automatically");
  });
});
