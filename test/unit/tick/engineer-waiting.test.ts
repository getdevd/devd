import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { nudgeIdleEngineer, stopIdleEngineer } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { endElapsedWaits } from "../../../src/tick/wait-stop.ts";
import { messagesOfKind } from "../../helpers/alarm-messages.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const WAKE = "wait ended: the host load; check it and continue, or run devd waiting again";

class Pane extends StubRunner {
  override async activity() {
    return ok({ quiet_s: 0, tool_running: false });
  }
  override async pane() {
    return ok("idle prompt\n");
  }
}

function world() {
  const dir = tempDir("devd-waiting-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Pane();
  const insert = (id: string, name: string, role: "engineer" | "tl", card: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: 1_000,
    });
  insert(ID, "eng:A-1", "engineer", "A-1");
  insert("00000000-0000-4000-8000-0000000000a1", "tl:p1", "tl", null);
  runner.status_.set(ID, "running");
  const life = { store, runner, clock, lockDir: join(dir, "l"), rolesDir: join(dir, "r") };
  // A tick pass has a time budget that starts at its first call, so each pass gets a new one.
  const fresh = () => ({
    store,
    life,
    tally: newTally(),
    failed: false,
    calls: new TickCalls(clock),
  });
  const ctx = fresh();
  const idle = () => store.setIdleSince(ID, clock.now() - 301_000);
  const tick = async () => {
    const pass = fresh();
    await endElapsedWaits(pass, "p1");
    await nudgeIdleEngineer(pass, "p1");
    await stopIdleEngineer(pass, "p1");
  };
  const to = (addr: string) => store.messagesOf([addr]).filter((m) => m.to_addr === addr);
  const toEng = () => to("eng:A-1");
  return { store, clock, ctx, fresh, idle, tick, to, toEng, runner, dir };
}

describe("an Engineer with a stored wait", () => {
  test("is not nudged or stopped during the wait, and is nudged after it", async () => {
    const w = world();
    w.idle();
    w.store.setWait(ID, "the host load", 30);
    w.clock.advance(29 * MIN);
    w.idle();
    await w.tick();
    await w.tick();
    expect(w.store.getSession(ID)?.nudges_in_attempt).toBe(0);
    expect(w.runner.stops).toEqual([]);
    expect(w.to("tl:p1")).toEqual([]);
    w.clock.advance(MIN);
    await w.tick();
    // The wake is the only message; read it, then the idle nudge returns.
    expect(w.toEng().map((m) => m.text)).toEqual([WAKE]);
    for (const m of w.toEng()) w.store.ackMessages([m.id], ["eng:A-1"]);
  });

  test("gets one wake at the wait length and nobody else gets a message", async () => {
    const w = world();
    w.store.setWait(ID, "the host load", 30);
    w.clock.advance(30 * MIN);
    await w.tick();
    await w.tick();
    expect(w.toEng().map((m) => m.text)).toEqual([WAKE]);
    expect(w.to("tl:p1")).toEqual([]);
    expect(w.to("em")).toEqual([]);
    expect(w.store.getSession(ID)).toMatchObject({ wait_reason: null, wait_minutes: null });
  });

  test("nudging resumes after the wait ends", async () => {
    const w = world();
    w.store.setWait(ID, "the host load", 30);
    w.clock.advance(31 * MIN);
    await endElapsedWaits(w.ctx, "p1");
    for (const m of w.toEng()) w.store.ackMessages([m.id], ["eng:A-1"]);
    w.idle();
    await nudgeIdleEngineer(w.fresh(), "p1");
    expect(w.store.getSession(ID)?.nudges_in_attempt).toBe(1);
  });

  test("done, stuck, ask and a stop clear the wait and no wake follows", async () => {
    const clears: [string, (w: ReturnType<typeof world>) => void][] = [
      ["done", (w) => w.store.appendEvent("card.done", { card: "A-1", session: ID })],
      ["stuck", (w) => w.store.appendEvent("card.blocked", { card: "A-1", session: ID })],
      [
        "ask",
        (w) =>
          w.store.addMessage({
            kind: "session-ask",
            type: "ask",
            from: ID,
            to: "tl:p1",
            text: "q?",
          }),
      ],
      ["stop", (w) => w.store.recordSessionExit(ID, "stop")],
    ];
    for (const [name, end] of clears) {
      const w = world();
      w.store.setWait(ID, "the host load", 30);
      end(w);
      expect(w.store.getSession(ID)).toMatchObject({ wait_reason: null, wait_minutes: null });
      w.clock.advance(31 * MIN);
      await endElapsedWaits(w.ctx, "p1");
      expect(w.toEng().filter((m) => m.text === WAKE)).toEqual([]);
      expect(name).toBeString();
    }
  });
});

describe("the wait total", () => {
  test("adds renewals of one reason and restarts on a new reason", () => {
    const w = world();
    expect(w.store.setWait(ID, "a", 180)).toBe(180);
    expect(w.store.setWait(ID, "a", 59)).toBe(239);
    expect(w.store.setWait(ID, "b", 120)).toBe(120);
    w.store.clearWait(ID, false);
    expect(w.store.getSession(ID)?.wait_total_minutes).toBe(120);
    w.store.appendEvent("card.blocked", { card: "A-1", session: ID });
    expect(w.store.getSession(ID)?.wait_total_minutes).toBe(120);
    w.store.appendEvent("card.done", { card: "A-1", session: ID });
    expect(w.store.getSession(ID)).toMatchObject({
      wait_total_reason: null,
      wait_total_minutes: null,
    });
  });
});

describe("the long wait audit line", () => {
  async function audit(w: ReturnType<typeof world>): Promise<string[]> {
    const before = messagesOfKind(w.store, "audit-long-wait").length;
    const ctx: AuditCtx = {
      store: w.store,
      config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
      life: w.ctx.life,
      tally: newTally(),
      failed: false,
      calls: new TickCalls(w.clock),
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    await runAudit(ctx);
    // The lines this pass stored.
    return messagesOfKind(w.store, "audit-long-wait")
      .slice(before)
      .map((m) => `${m.to_addr}: ${m.text}`);
  }

  test("one line to the TL over 4 hours of the same reason, across ticks", async () => {
    const w = world();
    w.store.setWait(ID, "the host load", 240);
    w.store.setWait(ID, "the host load", 1);
    const first = await audit(w);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("tl:p1");
    expect(first[0]).toContain("the host load");
    expect(first[0]).toContain("4h01m");
    w.clock.advance(MIN);
    expect(await audit(w)).toEqual([]);
    w.clock.advance(MIN);
    expect(await audit(w)).toEqual([]);
    // A long wait is not sent again at any age.
    w.clock.advance(48 * 60 * MIN);
    expect(await audit(w)).toEqual([]);
  });

  test("the line reaches the TL address when no TL session runs", async () => {
    const w = world();
    w.store.recordSessionExit("00000000-0000-4000-8000-0000000000a1", "stop");
    w.store.setWait(ID, "the host load", 240);
    w.store.setWait(ID, "the host load", 1);
    const lines = await audit(w);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("tl:p1:");
  });

  test("no line at 3h59m, and none when the reason changes", async () => {
    const w = world();
    w.store.setWait(ID, "a", 180);
    w.store.setWait(ID, "a", 59);
    expect(await audit(w)).toEqual([]);
    const v = world();
    v.store.setWait(ID, "a", 180);
    v.store.setWait(ID, "b", 120);
    expect(await audit(v)).toEqual([]);
  });
});

describe("the nudge text and the role text", () => {
  test("name devd waiting and keep devd ask for a human's question", async () => {
    const w = world();
    w.idle();
    await nudgeIdleEngineer(w.ctx, "p1");
    const nudge = w.toEng()[0]?.text ?? "";
    const role = readFileSync(join(import.meta.dir, "../../../roles/engineer.md"), "utf8");
    for (const text of [nudge, role]) {
      expect(text).toContain("devd waiting");
      expect(text).not.toMatch(/wait[^.]*say what with `?devd ask/);
    }
    expect(nudge).toContain("only for a question that a human must answer");
    expect(nudge).not.toMatch(/background task[^.]*devd ask/);
  });
});

describe("the migration", () => {
  test("adds the five columns and keeps existing rows", () => {
    const path = join(tempDir("devd-waiting-mig-"), "devd.db");
    const db = new Database(path, { create: true, strict: true });
    const beforeWaiting = 100;
    for (const m of MIGRATIONS.filter((m) => m.version <= beforeWaiting)) db.run(m.sql);
    db.run(`PRAGMA user_version = ${beforeWaiting}`);
    db.run(
      `INSERT INTO sessions (session_id, name, role, card_id, project, machine, runtime, handle, cwd, status, started_at)
       VALUES ('s1', 'eng:A-1', 'engineer', 'A-1', 'p1', 'hq', 'fake', 's1', '/w', 'running', 5)`,
    );
    const before = db.query("SELECT * FROM sessions").get();
    db.close();
    const opened = Store.open(path, new FakeClock(1));
    expect(opened.ok).toBe(true);
    if (opened.ok) opened.value.close();
    const raw = new Database(path, { strict: true });
    const row = raw.query<Record<string, unknown>, []>("SELECT * FROM sessions").get() ?? {};
    raw.close();
    for (const c of [
      "wait_reason",
      "wait_started_at",
      "wait_minutes",
      "wait_total_reason",
      "wait_total_minutes",
    ])
      expect(row).toHaveProperty(c, null);
    expect({ ...row, wait_reason: undefined }).toMatchObject(
      Object.fromEntries(Object.entries(before ?? {}).filter(([, v]) => v !== undefined)),
    );
  });
});
