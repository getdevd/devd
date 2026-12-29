import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { VERSION } from "../../../src/core/version.ts";
import { expectResume, gone, world } from "../../helpers/tick-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

describe("devd tick config and usage", () => {
  const load = (tick?: unknown) => {
    const home = tempDir();
    const path = join(home, "config.json");
    writeFileSync(path, JSON.stringify(tick === undefined ? {} : { tick }));
    return loadConfig(path);
  };

  test("interval_seconds defaults to 60 and is checked", async () => {
    const { tickIntervalSeconds } = await import("../../../src/core/config.ts");
    expect(tickIntervalSeconds).toBeDefined();
    const none = load();
    expect(none.ok && tickIntervalSeconds(none.value)).toBe(60);
    const ok1 = load({ interval_seconds: 1 });
    expect(ok1.ok && tickIntervalSeconds(ok1.value)).toBe(1);
    for (const bad of [{ interval_seconds: 0 }, { interval_seconds: 30.5 }, { extra: 1 }])
      expect(load(bad).ok).toBe(false);
  });

  test("an argument is a usage error and --help lists tick", async () => {
    const w = world();
    const r = await w.tick(["tick", "x"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err.startsWith("devd tick: ")).toBe(true);
    expect(r.err).toContain("\nusage: devd tick\n");
    const help = await w.tick(["--help"]);
    expect(help.out).toContain("\n  tick ");
  });
});

describe("devd tick, gone sessions", () => {
  test("a crash is resumed once, with one record each", async () => {
    const w = world();
    const id = w.seed(gone("A-1"));
    const exitId = w.db((s) => s.sessionEvents(id).findLast((e) => e.kind === "session.exit")?.id);
    const first = await w.tick();
    expect(first).toEqual({ code: 0, out: "", err: "" });
    expectResume(
      w.messages(),
      "devd tick resumed you after the process ended. Continue where you stopped.",
    );
    expect(w.real.resumes[0]?.session.sessionId).toBe(id);
    expect(w.db((s) => s.autoResumesOf(id, "crash"))).toBe(1);
    expect(w.without(["tick.run"])).toEqual([
      { kind: "tick.act", key: `exit:${exitId}`, card: "A-1", session: id, action: "resume" },
    ]);
    expect(w.kind("tick.run").map(({ id: _i, kind: _k, ...d }) => d)).toEqual([
      {
        project: "p",
        flag_keys: [],
        rows: 1,
        acted: 1,
        flags: 0,
        notices: 0,
        errors: 0,
        unreachable: [],
        version: VERSION,
      },
    ]);
    const acts = w.eventsOf("tick.act").length;
    // The next scan reads the session as running: nothing is gone any more.
    w.real.statusOf.set(id, ok("running"));
    await w.tick();
    expect(w.real.resumes).toHaveLength(1);
    expect(w.eventsOf("tick.act")).toHaveLength(acts);
    const autoIds = w.eventsOf("session.auto-resume").map((e) => e.id);
    expect(autoIds[0]).toBeLessThan(w.eventsOf("tick.act")[0]?.id ?? 0);
  });

  test("wall-time says so; done and stop do nothing", async () => {
    const w = world();
    w.seed(gone("A-1", { exit: "wall-time" }));
    w.seed(gone("A-2", { exit: "done" }));
    w.seed(gone("A-3", { exit: "stop" }));
    const r = await w.tick();
    expect(r.code).toBe(0);
    expectResume(
      w.messages(),
      "devd tick resumed you after the wall-time limit. Continue where you stopped.",
    );
    expect(w.kind("tick.act")).toHaveLength(1);
    expect(w.kind("tick.flag")).toHaveLength(0);
  });

  test("an end 61 minutes after a crash resume is resumed again, with no flag", async () => {
    const w = world();
    const id = w.seed(gone("A-1"));
    w.db((s) => s.recordAutoResume(id, "crash"));
    w.db((s) => s.markSessionResumed(id));
    w.clock.advance(61 * 60_000);
    w.db((s) => s.recordSessionExit(id, null));
    expect((await w.tick()).code).toBe(0);
    expect(w.real.resumes).toHaveLength(1);
    expect(w.kind("tick.flag")).toHaveLength(0);
  });

  test("an end 10 minutes after a crash resume is held: no later pass resumes it", async () => {
    const w = world();
    const id = w.seed(gone("A-1"));
    w.db((s) => s.recordAutoResume(id, "crash"));
    w.db((s) => s.markSessionResumed(id));
    w.clock.advance(10 * 60_000);
    w.db((s) => s.recordSessionExit(id, null));
    // The first pass sees the exit 3 hours late; the next pass is 2 hours after that.
    for (const wait of [180, 120]) {
      w.clock.advance(wait * 60_000);
      expect((await w.tick()).code).toBe(0);
      expect(w.real.resumes).toHaveLength(0);
      expect(w.kind("tick.flag").map((f) => f.text)).toEqual([
        "A-1 ended again after a resume (the process ended)",
      ]);
    }
  });

  test("a second end after a resume is a flag", async () => {
    const w = world();
    const id = w.seed(gone("A-1"));
    w.db((s) => s.recordAutoResume(id, "crash"));
    expect((await w.tick()).code).toBe(0);
    expect(w.real.resumes).toHaveLength(0);
    const exitId = w.db((s) => s.sessionEvents(id).findLast((e) => e.kind === "session.exit")?.id);
    expect(w.without(["tick.run", "tick.level-skipped", "tick.notice"])).toEqual([
      {
        kind: "tick.flag",
        project: "p",
        card: "A-1",
        key: `exit:${exitId}`,
        text: "A-1 ended again after a resume (the process ended)",
      },
    ]);
    await w.tick();
    // The second pass holds the same flag and writes no second event.
    expect(w.kind("tick.flag")).toHaveLength(1);
    expect(w.kind("tick.run").map((r) => r.flag_keys)).toEqual([
      [`exit:${exitId}`],
      [`exit:${exitId}`],
    ]);
  });

  test("the session is the newest one on the row's machine", async () => {
    const w = world();
    w.seed(gone("A-1", { machine: "vm" }));
    const newer = w.seed(gone("A-1", { machine: "vm" }));
    w.seed(gone("A-1", { machine: "hq" }));
    const scan = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        rows: [{ card_id: "A-1", machine: "vm", attention: "gone", exit_reason: null }],
      }),
      stderr: "",
    });
    expect((await w.tick(["tick"], { scan })).code).toBe(0);
    expect(w.transport.calls.filter((c) => c.argv.includes("resume"))).toHaveLength(1);
    expect(w.eventsOf("tick.act")[0]?.session).toBe(newer);
  });

  test("a row with no session on its machine is an error", async () => {
    const w = world();
    w.seed(gone("A-1", { machine: "hq" }));
    const scan = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ rows: [{ card_id: "A-1", machine: "vm", attention: "gone" }] }),
      stderr: "",
    });
    const r = await w.tick(["tick"], { scan });
    expect(r.code).toBe(1);
    expect(w.real.resumes).toHaveLength(0);
    expect(w.without(["tick.run"])).toEqual([
      {
        kind: "tick.error",
        project: "p",
        card: "A-1",
        stage: "session",
        error: "no session for A-1 on vm",
        version: VERSION,
      },
    ]);
  });

  test("tick recovers pending messages but leaves done, blocked and stopped Engineers gone", async () => {
    const w = world();
    const a1 = w.seed(gone("A-1", { unread: true }));
    const a2 = w.seed(gone("A-2", { done: true }));
    const a3 = w.seed(gone("A-3", { exit: "blocked", block: "other", unread: true }));
    const a4 = w.seed(gone("A-4", { exit: "blocked", block: "cap", done: true }));
    const stopped = w.seed(gone("A-5", { exit: "stop", unread: true }));
    const r = await w.tick();
    expect(r.code).toBe(0);
    expect(new Set(w.real.resumes.map((r) => r.session.sessionId))).toEqual(new Set([a1]));
    expect(w.db((s) => [a2, a3, a4, stopped].map((id) => s.getSession(id)?.status))).toEqual([
      "gone",
      "gone",
      "gone",
      "gone",
    ]);
    // The resumed fake session has no pane yet, so its first dead read is recorded.
    expect(w.without(["tick.run", "tick.dead-seen"])).toEqual([]);
  });
});

describe("devd tick text builders", () => {
  test("each line is the card and its fixed phrase", async () => {
    const rules = await import("../../../src/tick/rules.ts").catch(() => null);
    expect(rules?.TICK_NOTICE_FORMS).toBeDefined();
    if (rules === undefined || rules === null) return;
    const { TICK_NOTICE_FORMS, blockedLine, capLimitLine, endedAgainLine, unreachableLine } = rules;
    const forms = (text: string, who: string) =>
      TICK_NOTICE_FORMS.filter((f) => text.startsWith(`${who} ${f}`));
    expect(forms(blockedLine("A-1", null), "A-1")).toEqual(["is blocked:"]);
    expect(blockedLine("A-1", null)).toBe("A-1 is blocked: no reason recorded");
    expect(forms(capLimitLine("A-1", "r"), "A-1")).toEqual(["is at the review cap limit"]);
    expect(forms(endedAgainLine("A-1", "the process ended"), "A-1")).toEqual([
      "ended again after a resume",
    ]);
    expect(forms(unreachableLine("A-1", "vm", "e"), "A-1")).toEqual(["is unreachable on"]);
    expect(unreachableLine("A-1", "vm", "e")).toBe("A-1 is unreachable on vm for 3 ticks: e");
  });
});
