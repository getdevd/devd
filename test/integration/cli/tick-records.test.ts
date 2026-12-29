import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Store } from "../../../src/core/store.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { cardBranch } from "../../helpers/card-worktree.ts";
import { gone, raiser, realScan, TWO_PROJECTS, world } from "../../helpers/tick-world.ts";

describe("devd tick, records and errors", () => {
  const rowsOf =
    (...rows: object[]) =>
    async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ rows }),
      stderr: "",
    });

  test("a resume that throws is an error; the other rows still act", async () => {
    const w = world();
    const first = w.seed(gone("A-1"));
    w.seed(gone("A-2"));
    const original = w.real.resume.bind(w.real);
    w.real.resume = async (session, spec) => {
      if (session.sessionId === first) throw new Error("tmux exploded");
      return original(session, spec);
    };
    const both = rowsOf(
      { card_id: "A-1", machine: "hq", attention: "gone", exit_reason: null },
      { card_id: "A-2", machine: "hq", attention: "gone", exit_reason: null },
    );
    expect((await w.tick(["tick"], { scan: both })).code).toBe(1);
    expect(w.kind("tick.error").map((e) => [e.card, e.stage, e.error])).toEqual([
      ["A-1", "resume", "tmux exploded"],
    ]);
    expect(w.kind("tick.act").map((e) => e.card)).toEqual(["A-2"]);
    w.real.resume = original;
    // A-2 now runs, so its row is skipped; A-1 is resumed.
    expect((await w.tick(["tick"], { scan: both })).code).toBe(0);
    expect(w.kind("tick.act").map((e) => e.card)).toEqual(["A-2", "A-1"]);
  });

  test("an exception in one row is a row error and the other rows still act", async () => {
    const w = world();
    w.seed(gone("A-1"));
    w.seed(gone("A-2"));
    w.seed(gone("A-3"));
    const store = (real: Store): Store =>
      new Proxy(real, {
        get(target, prop) {
          if (prop !== "lastAutoResumeAt") return Reflect.get(target, prop);
          return (id: string, cause: "crash") => {
            if (target.getSession(id)?.card_id === "A-2") throw new Error("store is confused");
            return target.lastAutoResumeAt(id, cause);
          };
        },
      });
    const r = await w.tick(["tick"], {}, { tick: { store } });
    expect(r.code).toBe(1);
    expect(w.kind("tick.error").map((e) => [e.card, e.stage, e.error])).toEqual([
      ["A-2", "row", "store is confused"],
    ]);
    expect(w.kind("tick.act").map((e) => e.card)).toEqual(["A-1", "A-3"]);
  });

  test.each([
    [
      "exit 1",
      async () => ({ exitCode: 1, stdout: "", stderr: "x" }),
      "scan exited 1 (devd scan --tl p): x",
    ],
    [
      "bad JSON",
      async () => ({ exitCode: 0, stdout: "nope", stderr: "" }),
      "scan output is not JSON",
    ],
    [
      "bad rows",
      async () => ({ exitCode: 0, stdout: '{"rows":"bad"}', stderr: "" }),
      "scan output is not an array of rows",
    ],
    [
      "a throw",
      async (): Promise<CommandResult> => {
        throw new Error("kaboom");
      },
      "kaboom",
    ],
  ])("a scan failure (%s) skips that project only", async (_n, failing, message) => {
    const w = world(TWO_PROJECTS);
    w.seed(gone("B-1", { project: "q" }));
    const scan = (project: string) => (project === "p" ? failing() : realScan(w, project));
    const r = await w.tick(["tick"], { scan });
    expect(r.code).toBe(1);
    const errors = w.kind("tick.error");
    expect(errors.map((e) => [e.project, e.card, e.stage, e.error])).toEqual([
      ["p", null, "scan", message],
    ]);
    expect(w.kind("tick.run").map((e) => [e.project, e.rows, e.errors])).toEqual([
      ["p", 0, 1],
      ["q", 1, 0],
    ]);
    expect(w.kind("tick.act").map((e) => e.card)).toEqual(["B-1"]);
  });

  test("a held lock is a skip", async () => {
    const w = world();
    w.seed(gone("A-1"));
    const lock = await sessionsLock({ lockDir: join(w.home, ".devd", "locks"), clock: w.clock });
    if (!lock.ok) throw new Error(lock.error);
    try {
      const r = await w.tick();
      expect(r).toEqual({ code: 0, out: "tick already running\n", err: "" });
    } finally {
      lock.value.release();
    }
    expect(w.ticks().map((e) => e.kind)).toEqual(["tick.skipped"]);
    expect(w.real.resumes).toHaveLength(0);
  });

  test("failing flag, beat and run appends are record errors and nothing aborts", async () => {
    const w = world(TWO_PROJECTS);
    w.seed(gone("A-1", { exit: "blocked", block: "other" }));
    w.raw(
      "CREATE TRIGGER no_flag BEFORE INSERT ON events WHEN NEW.kind = 'tick.flag' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    expect((await w.tick()).code).toBe(1);
    expect(w.kind("tick.error").map((e) => [e.card, e.stage])).toEqual([["A-1", "record"]]);
    expect(w.kind("tick.run")).toHaveLength(2);
    w.raw("DROP TRIGGER no_flag");

    w.raw(
      "CREATE TRIGGER no_beat BEFORE INSERT ON events WHEN NEW.kind = 'tick.beat' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const beat = await w.tick();
    expect(beat.code).toBe(1);
    expect(w.kind("tick.run")).toHaveLength(4);
    w.raw("DROP TRIGGER no_beat");

    w.raw(
      "CREATE TRIGGER no_run BEFORE INSERT ON events WHEN NEW.kind = 'tick.run' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const before = w.kind("tick.error").length;
    const run = await w.tick();
    expect(run.code).toBe(1);
    expect(w.kind("tick.error").length).toBe(before + 2);
    expect(w.kind("tick.run")).toHaveLength(4);
  });

  test("flags come before the project's run and every pass writes a beat", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "blocked", block: "other" }));
    await w.tick();
    const kinds = w.db((s) =>
      s
        .listEvents()
        .map((e) => e.kind)
        .filter(
          (k) =>
            k.startsWith("tick.") &&
            k !== "tick.start-skipped" &&
            k !== "tick.blocker" &&
            k !== "tick.orphan-check" &&
            // The own-share records are evidence for the HQ order check, not read here.
            k !== "tick.own-shares" &&
            k !== "tick.done-cleanup" &&
            k !== "tick.own-step" &&
            k !== "tick.stage-backfill" &&
            k !== "tick.maintenance",
        ),
    );
    // The project has no tech lead and no EM, so the owner hears of it and of both missing levels.
    expect(kinds).toEqual([
      "tick.beat",
      "tick.flag",
      "tick.level-skipped",
      "tick.level-skipped",
      "tick.level-skipped",
      "tick.notice",
      "tick.level-skipped",
      "tick.notice",
      "tick.notice",
      "tick.run",
      // The audit starts its wait for a free slot: no Engineer runs and no card is ready.
      "tick.audit",
    ]);
    expect(w.kind("tick.run").map((e) => e.notices)).toEqual([3]);
    expect(w.kind("tick.notice").map((e) => [e.level, e.to, e.text])).toEqual([
      ["owner", "owner", "devd tick: tl:p is down"],
      ["owner", "owner", "devd tick: em is down"],
      ["owner", "owner", "devd tick: A-1 is blocked: R"],
    ]);
    const empty = world({ claude_model: "claude-opus-5-5" });
    expect((await empty.tick()).code).toBe(0);
    expect(empty.db((s) => s.eventsOfKind("tick.beat")).length).toBe(1);
  });

  test("the default seams run under tick's own sessions lock", async () => {
    const w = world();
    const id = w.seed(gone("A-1", { exit: "blocked", block: "cap" }));
    const before = w.db((s) => s.reviewBudget("A-1").cap_extra);
    // No seam is replaced: the real scan finds the row and the real raise-cap raises by 3.
    // raise-cap reads the card branch: this one has a worktree and no change.
    const branch = cardBranch("A-1", []);
    const r = await w.tick(["tick"], {}, { cwd: branch.cwd, readChange: branch.readChange });
    expect(r).toEqual({ code: 0, out: "", err: "" });
    expect(w.db((s) => s.reviewBudget("A-1").cap_extra)).toBe(before + 3);
    expect(w.kind("tick.run").map((e) => e.rows)).toEqual([1]);
    expect(w.real.resumes.map((x) => x.session.sessionId)).toEqual([id]);
    expect(w.kind("tick.act").map((e) => e.action)).toEqual(["raise-cap", "resume"]);
  });

  test("tick calls no model, reviewer, code host or tracker", async () => {
    const w = world();
    w.seed(gone("A-1"));
    w.seed(gone("A-2", { exit: "blocked", block: "cap" }));
    expect((await w.tick(["tick"], { raiseCap: raiser(w, 0) })).code).toBe(0);
    expect(w.real.onceRequests).toHaveLength(0);
  });
});
