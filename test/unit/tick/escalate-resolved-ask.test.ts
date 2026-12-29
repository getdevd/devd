/** A flag for a block that is resolved (landed, resumed or replaced) is not escalated. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type EscalationLevel, loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { raiseCapBy } from "../../../src/gates/review/gate.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { cardBranch } from "../../helpers/card-worktree.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "b".repeat(40);

function open(dir = tempDir()) {
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

const ID = "00000000-0000-4000-8000-0000000000c1";

/** Counts resumes; the tick rules call nothing else of the runner here. */
class ResumeRunner implements SessionRunner {
  resumes = 0;
  /** Models the Engineer running again: true once the resume ran and the block is resolved. */
  running = false;
  async resume() {
    this.resumes++;
    this.running = true;
    return ok(undefined);
  }
  pane = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  activity = this.pane;
  start = this.pane;
  stop = this.pane;
  status = this.pane;
  usage = this.pane;
  buckets = this.pane;
  idle = this.pane;
  machineSessions = this.pane;
  outsideWork = this.pane;
  detach = this.pane;
  once = this.pane;
  sendKeys = this.pane;
}

/** A real tick pass over one blocked Engineer row of card A-1 whose block is at the review cap. */
function rig(
  raise: { exitCode: number; stderr: string } | "real",
  levels: EscalationLevel[] = ["tl"],
) {
  const clock = new FakeClock(1_000);
  const store = open();
  const sessions: { sid: string; name: string; role: "tl" | "engineer"; card: string | null }[] = [
    { sid: "s-tl", name: "tl:p", role: "tl", card: null },
    { sid: ID, name: "eng:A-1", role: "engineer", card: "A-1" },
  ];
  for (const { sid, name, role, card } of sessions)
    insertOpen(store, {
      session_id: sid,
      name,
      role,
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: 1_000,
    });
  store.recordSessionExit(ID, null);
  clock.advance(10);
  store.appendEvent("review.refused", { card: "A-1", reason: "cap-reached" });
  store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "cap" });
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "cap reached",
  });
  const runner = new ResumeRunner();
  const path = join(tempDir(), "config.json");
  writeFileSync(path, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const loaded = loadConfig(path);
  if (!loaded.ok) throw new Error("config");
  const told: string[][] = [];
  const life: LifecycleDeps = {
    store,
    runner: runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          rows: [
            {
              card_id: "A-1",
              machine: "hq",
              // The fake runner resolves the block: after the resume the row is not blocked.
              attention: runner.running ? "working" : "blocked",
              blocked_reason: runner.running ? null : "cap",
            },
          ],
        }),
        stderr: "",
      }),
      raiseCap: async () => {
        if (raise !== "real") return { stdout: "", ...raise };
        raiseCapBy(store, "A-1");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: levels, afterTicks: 1, noticesPerHour: 10 },
    tell: async (argv, before) => {
      before?.();
      told.push([...argv]);
      return { exitCode: 0, stdout: "queued", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async () => {
    ctx.tally = newTally();
    ctx.failed = false;
    await tickProject("p", ctx, produceRules);
  };
  const scanned = async () => JSON.parse((await ctx.seams.scan("p")).stdout).rows[0];
  return { store, told, runner, pass, scanned, ctx };
}

const LIMIT = { exitCode: 3, stderr: "refused review-cap-limit" };
const land = (store: Store) => store.recordLanding(CardId.parse("A-1"), SHA);

describe("a resolved ask does not escalate", () => {
  test("tick raises the cap, the Engineer runs again, the next pass writes nothing", async () => {
    const r = rig("real");
    await r.pass();
    expect(r.store.eventsOfKind("review.cap-raised")).toHaveLength(1);
    expect(r.runner.resumes).toBe(1);
    const acts = r.store.eventsOfKind("tick.act").map((e) => e.data.action);
    expect(acts).toEqual(["raise-cap", "resume"]);
    const block = r.store.cardEvents("A-1").findLast((e) => e.kind === "card.blocked");
    const resumes = r.store.eventsOfKind("session.resume").filter((e) => e.data.session === ID);
    expect(resumes.some((e) => e.id > (block?.id ?? Number.MAX_SAFE_INTEGER))).toBe(true);
    expect(r.store.getSession(ID)?.status).toBe("running");
    expect(r.runner.running).toBe(true);
    expect(await r.scanned()).toMatchObject({ attention: "working" });
    await r.pass();
    // The Engineer ran and the block is resolved: no second raise or resume.
    expect(r.runner.resumes).toBe(1);
    expect(r.store.eventsOfKind("tick.act").map((e) => e.data.action)).toEqual([
      "raise-cap",
      "resume",
    ]);
    // The pending block flag, offered to the escalation, writes nothing now.
    const { escalate } = await import("../../../src/tick/escalate.ts");
    const pending = r.store.cardEvents("A-1").findLast((e) => e.kind === "card.blocked");
    const stale = { card: "A-1", key: `block:${pending?.id}`, text: "A-1 is blocked: cap" };
    await escalate("p", r.ctx, [stale], () => {});
    expect(r.told).toEqual([]);
    // The block is resolved: the second pass flags nothing and tells no one.
    expect(r.store.eventsOfKind("tick.flag")).toEqual([]);
    expect(r.told).toEqual([]);
    expect(r.store.eventsOfKind("tick.notice")).toEqual([]);
  });

  test("a card that landed after the cap limit flag is not escalated", async () => {
    const r = rig(LIMIT);
    land(r.store);
    await r.pass();
    expect(r.told).toEqual([]);
  });

  test("the sequence of 2026-11-07: ask, cap raise, landing, next pass", async () => {
    const r = rig("real", ["tl", "owner"]);
    await r.pass();
    expect(r.store.eventsOfKind("review.cap-raised")).toHaveLength(1);
    land(r.store);
    await r.pass();
    await r.pass();
    expect(r.store.eventsOfKind("tick.notice")).toHaveLength(0);
    expect(r.told).toEqual([]);
  });

  test("a reason that changes before the next pass is not escalated for the old reason", async () => {
    const r = rig(LIMIT, ["tl", "owner"]);
    await r.pass();
    const old = r.store.eventsOfKind("tick.notice").map((e) => e.data.key);
    expect(old).toHaveLength(1);
    r.store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "other" });
    await r.pass();
    expect(r.store.eventsOfKind("tick.notice").filter((e) => e.data.key === old[0])).toHaveLength(
      1,
    );
  });

  test("an open ask on a card that is not landed escalates once", async () => {
    const r = rig(LIMIT);
    await r.pass();
    await r.pass();
    expect(r.told).toHaveLength(1);
    expect(r.store.eventsOfKind("tick.notice")).toHaveLength(1);
  });
});

describe("devd review raise-cap", () => {
  async function run(landed: boolean) {
    const home = tempDir();
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "m", machines: { hq: { slots: 4 } } }),
    );
    const store = open(join(home, ".devd"));
    if (landed) store.recordLanding(CardId.parse("A-1"), SHA);
    store.close();
    let out = "";
    let err = "";
    const unexpected = (): never => {
      throw new Error("unexpected call");
    };
    // The command reads the branch of the card: this one has a worktree and no change.
    const branch = cardBranch("A-1", []);
    const deps: CliDeps = {
      clock: new FakeClock(2_000),
      env: { HOME: home },
      cwd: branch.cwd,
      readChange: branch.readChange,
      out: (t: string) => {
        out += t;
      },
      err: (t: string) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
      reviewer: unexpected,
      verifyResults: storedVerifyResults,
      runner: unexpected,
      codeHost: unexpected,
      git: unexpected,
      readStdin: async () => "",
    };
    const code = await main(["review", "raise-cap", "A-1"], deps);
    const after = open(join(home, ".devd"));
    const raised = after.eventsOfKind("review.cap-raised").length;
    after.close();
    return { code, out, err, raised };
  }

  test("refuses a card with a landing commit and leaves the cap", async () => {
    const res = await run(true);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain(SHA);
    expect(res.raised).toBe(0);
  });

  test("raises the cap of a card with no landing commit", async () => {
    const res = await run(false);
    expect(res.code).toBe(0);
    expect(res.raised).toBe(1);
  });
});

describe("raiseCapBy, the HQ side of raise-cap", () => {
  test("refuses a landed card and leaves the cap", async () => {
    const mod = await import("../../../src/gates/review/gate.ts");
    const store = open();
    land(store);
    const res = mod.raiseCapBy(store, "A-1");
    expect(res.landed).toBe(SHA);
    expect(res.applied).toBe(0);
    expect(store.eventsOfKind("review.cap-raised")).toHaveLength(0);
  });
});

describe("the Engineer state of a block flag", () => {
  async function told(running: boolean) {
    const { escalate } = await import("../../../src/tick/escalate.ts");
    const store = open();
    insertOpen(store, {
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: 1_000,
    });
    if (!running) store.recordSessionExit(ID, null);
    const id = store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "cap" });
    const key = `block:${id}`;
    store.appendEvent("session.resume", { session: ID });
    const sent: string[] = [];
    await escalate(
      "p",
      {
        store,
        tell: async (argv) => {
          sent.push(argv.join(" "));
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        escalation: { to: ["owner"], afterTicks: 1 },
        life: { clock: new FakeClock(1_000) },
        tally: { notices: 0 },
      },
      [{ card: "A-1", key, text: "A-1 is blocked: cap" }],
      () => {},
    );
    return sent;
  }
  test("a running Engineer after the resume leaves no escalation", async () => {
    expect(await told(true)).toEqual([]);
  });
  test("an Engineer that is gone still escalates", async () => {
    expect(await told(false)).toHaveLength(1);
  });
});
