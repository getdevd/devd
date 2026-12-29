import { describe, expect, test } from "bun:test";
import { insertOpen } from "../../helpers/open-card.ts";
import { CAP_MESSAGE, expectResume, gone, raiser, uuid, world } from "../../helpers/tick-world.ts";

describe("devd tick, blocked sessions", () => {
  test.each(["hq", "vm"])("a first cap block on %s is raised and resumed", async (machine) => {
    const w = world();
    const id = w.seed(gone("A-1", { machine, exit: "blocked", block: "cap" }));
    const calls: string[] = [];
    const r = await w.tick(["tick"], { raiseCap: raiser(w, 0, calls) });
    expect(r.code).toBe(0);
    expect(calls).toEqual(["A-1"]);
    if (machine === "hq") expectResume(w.messages(), CAP_MESSAGE);
    else {
      const sent = w.transport.calls
        .map((c) => c.opts.stdin ?? "")
        .filter((t) => t.includes("raised"));
      expectResume(
        sent.map((t) => JSON.parse(t).message),
        CAP_MESSAGE,
      );
    }
    expect(w.db((s) => s.autoResumesOf(id, "cap"))).toBe(1);
    const blockId = w.db((s) => s.cardEvents("A-1").find((e) => e.kind === "card.blocked")?.id);
    expect(w.without(["tick.run"])).toEqual([
      { kind: "tick.act", key: `block:${blockId}`, card: "A-1", session: id, action: "raise-cap" },
      { kind: "tick.act", key: `block:${blockId}`, card: "A-1", session: id, action: "resume" },
    ]);
    const autoId = w.eventsOf("session.auto-resume")[0]?.id ?? 0;
    expect(autoId).toBeLessThan(w.eventsOf("tick.act")[1]?.id ?? 0);
  });

  test("a rebase-cap block is raised and resumed; a receipt skips the raise", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "blocked", block: "rebase-cap" }));
    const calls: string[] = [];
    await w.tick(["tick"], { raiseCap: raiser(w, 0, calls) });
    expect(calls).toEqual(["A-1"]);
    expect(w.real.resumes).toHaveLength(1);

    const v = world();
    v.seed(gone("A-1", { exit: "blocked", block: "cap" }));
    v.db((s) => s.appendEvent("review.cap-raised", { card: "A-1", cap: 6 }));
    const none: string[] = [];
    expect((await v.tick(["tick"], { raiseCap: raiser(v, 1, none) })).code).toBe(0);
    expect(none).toEqual([]);
    expect(v.real.resumes).toHaveLength(1);
  });

  test("the limit flags on every tick and raises no more", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "blocked", block: "cap", reason: "stuck" }));
    const calls: string[] = [];
    const seams = { raiseCap: raiser(w, 3, calls) };
    expect((await w.tick(["tick"], seams)).code).toBe(0);
    await w.tick(["tick"], seams);
    expect(calls).toEqual(["A-1"]);
    expect(w.real.resumes).toHaveLength(0);
    expect(w.kind("tick.act").map((e) => e.action)).toEqual(["cap-limit"]);
    // Each pass holds the flag; the event is written once.
    expect(w.kind("tick.flag").map((e) => e.text)).toEqual([
      "A-1 is at the review cap limit: stuck; run devd review report --card A-1",
    ]);
    expect(w.kind("tick.run").map((r) => r.flags)).toEqual([1, 1]);
  });

  test("a failed raise is an error and is tried again", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "blocked", block: "cap" }));
    const calls: string[] = [];
    const r = await w.tick(["tick"], { raiseCap: raiser(w, 1, calls) });
    expect(r.code).toBe(1);
    expect(w.kind("tick.error").map((e) => [e.stage, e.card])).toEqual([["raise", "A-1"]]);
    expect(w.real.resumes).toHaveLength(0);
    await w.tick(["tick"], { raiseCap: raiser(w, 1, calls) });
    expect(calls).toEqual(["A-1", "A-1"]);
  });

  test("any other block is a flag; so is a block with no operation or no event", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "blocked", block: "other", reason: "need a decision" }));
    w.seed(gone("A-2", { exit: "blocked", block: "no-operation", reason: "R" }));
    const bare = w.seed(gone("A-3", { exit: "blocked" }));
    const r = await w.tick();
    expect(r.code).toBe(0);
    expect(w.real.resumes).toHaveLength(0);
    const flags = w.kind("tick.flag");
    expect(flags.map((e) => e.text)).toEqual([
      "A-1 is blocked: need a decision",
      "A-2 is blocked: R",
      "A-3 is blocked: no reason recorded",
    ]);
    const exitId = w.db(
      (s) => s.sessionEvents(bare).findLast((e) => e.kind === "session.exit")?.id,
    );
    expect(flags[2]?.key).toBe(`exit:${exitId}`);
    expect(flags[0]?.key).toMatch(/^block:/);
  });

  test("a rebase conflict is resumed once, then flagged", async () => {
    const w = world();
    const id = w.seed(gone("A-1", { exit: "blocked", block: "rebase", reason: "conflicts" }));
    await w.tick();
    expectResume(
      w.messages(),
      "The card does not rebase onto the default branch. Follow the rebase-conflict step of your role file; block again only if a conflict is outside the card's scope.",
    );
    expect(w.db((s) => s.autoResumesOf(id, "rebase"))).toBe(1);
    expect(w.kind("tick.act").map((e) => e.action)).toEqual(["resume"]);
    // The session blocks again on the same kind of conflict.
    w.db((s) => {
      s.appendEvent("ship.call", { card: "A-1", outcome: "refused", reason: "rebase-conflict: y" });
      s.appendEvent("card.blocked", { session: id, card: "A-1", reason: "conflicts again" });
      s.recordSessionExit(id, "blocked");
    });
    await w.tick();
    expect(w.real.resumes).toHaveLength(1);
    expect(w.kind("tick.flag").map((e) => e.text)).toEqual(["A-1 is blocked: conflicts again"]);
  });

  test("a raise then a failed resume is retried at the resume only", async () => {
    const w = world();
    const id = w.seed(gone("A-1", { exit: "blocked", block: "cap" }));
    const calls: string[] = [];
    const seams = { raiseCap: raiser(w, 0, calls) };
    w.real.failingResumes = 1;
    expect((await w.tick(["tick"], seams)).code).toBe(1);
    expect(w.kind("tick.error").map((e) => e.stage)).toEqual(["resume"]);
    expect(w.eventsOf("review.cap-raised")).toHaveLength(1);
    expect(w.eventsOf("session.auto-resume")).toHaveLength(0);
    expect(w.kind("tick.act").map((e) => e.action)).toEqual(["raise-cap"]);
    // The refused resume backs off 60 s: the tick at 59 s makes no call.
    w.clock.advance(59_000);
    await w.tick(["tick"], seams);
    expect(w.db((s) => s.autoResumesOf(id, "cap"))).toBe(0);
    w.clock.advance(1_000);
    expect((await w.tick(["tick"], seams)).code).toBe(0);
    expect(calls).toEqual(["A-1"]);
    expect(w.db((s) => s.autoResumesOf(id, "cap"))).toBe(1);
    expect(w.kind("tick.act").map((e) => e.action)).toEqual(["raise-cap", "resume"]);
  });

  test("a resume that is refused is an error with its reason", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "blocked", block: "cap", status: "running" }));
    // The scan says gone, the store says running: tick skips the row with no call.
    const scan = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        rows: [{ card_id: "A-1", machine: "hq", attention: "blocked", exit_reason: "blocked" }],
      }),
      stderr: "",
    });
    expect((await w.tick(["tick"], { scan, raiseCap: raiser(w, 0) })).code).toBe(0);
    expect(w.kind("tick.error")).toHaveLength(0);
    expect(w.real.resumes).toHaveLength(0);

    const v = world();
    const id = v.seed(gone("A-1", { exit: "blocked", block: "cap" }));
    const busy: string[] = [];
    v.db((s) => {
      for (let i = 0; i < 4; i++) {
        const taken = uuid();
        busy.push(taken);
        insertOpen(s, {
          session_id: taken,
          name: `eng:B-${i}`,
          role: "engineer",
          card_id: `B-${i}`,
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: "h",
          cwd: "/w",
          status: "running",
          started_at: 1,
        });
        v.real.panes.set(taken, "live");
      }
    });
    const calls: string[] = [];
    const seams = { raiseCap: raiser(v, 0, calls) };
    expect((await v.tick(["tick"], seams)).code).toBe(0);
    expect(v.kind("tick.error")).toHaveLength(0);
    const e = v.kind("tick.deferral").filter((x) => x.stage === "resume");
    expect(e.map((x) => [x.card, x.stage])).toEqual([["A-1", "resume"]]);
    expect(e[0]?.error).toBe(
      "resume refused: no machine has a free slot for p [hq: full (eng:B-0, eng:B-1, eng:B-2, eng:B-3)]",
    );
    expect(v.real.resumes).toHaveLength(0);
    // The slots free up: the first tick after the 60 s backoff resumes once and raises no second time.
    v.db((s) => {
      for (const taken of busy) s.recordSessionExit(taken, "done");
    });
    v.clock.advance(60_000);
    expect((await v.tick(["tick"], seams)).code).toBe(0);
    expect(calls).toEqual(["A-1"]);
    expect(v.real.resumes).toHaveLength(1);
    expect(v.db((s) => s.autoResumesOf(id, "cap"))).toBe(1);
    expect(v.kind("tick.act").map((x) => x.action)).toEqual(["raise-cap", "resume"]);
    // The tick after that does nothing for this card: no act, deferral, error or resume event.
    const own = () => [
      ...["tick.act", "tick.deferral", "tick.error"].map(
        (k) => v.eventsOf(k).filter((x) => x.card === "A-1").length,
      ),
      v.eventsOf("session.resume").filter((x) => x.session === id).length,
    ];
    const before = own();
    await v.tick(["tick"], seams);
    expect(v.real.resumes).toHaveLength(1);
    expect(v.kind("tick.act")).toHaveLength(2);
    expect(own()).toEqual(before);
  });

  test("a store write that fails after the runner resumed is a record error", async () => {
    const w = world();
    w.seed(gone("A-1"));
    w.raw(
      "CREATE TRIGGER no_resume BEFORE INSERT ON events WHEN NEW.kind = 'session.resume' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect((await w.tick()).code).toBe(1);
    expect(w.real.resumes).toHaveLength(1);
    expect(w.kind("tick.error").map((x) => [x.card, x.stage])).toEqual([["A-1", "record"]]);
    expect(w.kind("tick.act")).toHaveLength(0);
  });

  test("a tick.act append that fails after the raise is a record error; the next tick resumes", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "blocked", block: "cap" }));
    const calls: string[] = [];
    const seams = { raiseCap: raiser(w, 0, calls) };
    w.raw(
      "CREATE TRIGGER no_act BEFORE INSERT ON events WHEN NEW.kind = 'tick.act' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect((await w.tick(["tick"], seams)).code).toBe(1);
    expect(w.kind("tick.error").map((e) => e.stage)).toEqual(["record"]);
    expect(w.real.resumes).toHaveLength(0);
    w.raw("DROP TRIGGER no_act");
    expect((await w.tick(["tick"], seams)).code).toBe(0);
    expect(calls).toEqual(["A-1"]);
    expect(w.real.resumes).toHaveLength(1);
  });
});
