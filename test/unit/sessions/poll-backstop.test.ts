import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { PaneReading, SessionRunner } from "../../../src/sessions/runner.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_000_000_000;
const SEC = 1000;
const EM = "00000000-0000-4000-8000-000000000001";
const TL = "00000000-0000-4000-8000-000000000002";
const ENG = "00000000-0000-4000-8000-000000000003";

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

function setup() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const waitsDir = join(tempDir(), "waits");
  mkdirSync(waitsDir, { recursive: true });
  const state: { reading: PaneReading; unreadable: boolean } = {
    reading: { quiet_s: 0, tool_running: false },
    unreadable: false,
  };
  const typed: { target: string; text: string }[] = [];
  const resumes: string[] = [];
  const stops: string[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    status: async () => ok("running"),
    stop: async (ref) => {
      stops.push(ref.sessionId);
      return ok("stopped");
    },
    resume: async (ref) => {
      resumes.push(ref.sessionId);
      return ok(undefined);
    },
    activity: async () =>
      state.unreadable ? err({ kind: "status-failed", detail: "no pane" }) : ok(state.reading),
  };
  const deps: LifecycleDeps = {
    store,
    runner,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir,
    typeInto: async (row, text) => {
      typed.push({ target: row.session_id, text });
      return null;
    },
  };
  const add = (id: string, name: string, role: "em" | "tl" | "engineer", idle = true) => {
    insertOpen(store, {
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p1",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 1000 * SEC,
    });
    if (idle) store.setIdleSince(id, NOW);
  };
  let said = 0;
  const say = (to: string, text = `hello${++said}`) =>
    store.addMessage({ kind: "owner-line", type: "message", from: "owner", to, text });
  const pass = (address: string) => recoverFor(address, deps, {});
  const tick = async () => {
    const cli = depsFor(
      { home: tempDir(), clock },
      () => {},
      () => {},
    );
    return tickPass({ ...cli, runner: () => runner }, {}, deps, main);
  };
  const row = (id: string) => {
    const r = store.getSession(id);
    if (r === null) throw new Error("no row");
    return r;
  };
  return { clock, store, state, typed, resumes, stops, deps, waitsDir, add, say, pass, tick, row };
}

const waitLock = (dir: string, id: string) =>
  writeFileSync(join(dir, `${id}.lock`), JSON.stringify({ pid: process.pid, token: "t" }));

describe("devd poll types the delivery text into an idle EM or TL with no wait", () => {
  test("one pass types once and leaves the row as it was", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    const id = t.say("em");
    t.clock.advance(1 * SEC);
    const before = t.row(EM);
    await t.pass("em");
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]?.target).toBe(EM);
    expect(t.typed[0]?.text).toBe(`devd: new message ${id} from owner; run devd inbox`);
    const after = t.row(EM);
    expect(after).toMatchObject({
      session_id: EM,
      status: before.status,
      idle_since: before.idle_since,
    });
    expect(t.store.wakesAfter(EM, 0)).toBe(0);
  });

  test("a 5000-character multi-line text is never typed; the store keeps it", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    const long = `${"line of text\n".repeat(400)}tail`;
    const id = t.say("em", long);
    t.clock.advance(1 * SEC);
    await t.pass("em");
    const typed = t.typed[0]?.text ?? "";
    expect(typed).toContain(`message ${id} `);
    expect(typed).not.toMatch(/[\r\n]/);
    expect(typed.length).toBeLessThan(400);
    expect(typed).not.toContain("line of text");
    expect(t.store.getMessage(id)?.acked_at).toBeNull();
    // The inbox read still returns the full text.
    expect(t.store.pendingMessages([EM, "em"]).map((m) => [m.id, m.text])).toEqual([[id, long]]);
  });

  test("60 pending messages of about 23 KB type one short pointer that counts them", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    const ids = Array.from({ length: 60 }, (_, i) => t.say("em", `${i}: ${"x".repeat(380)}\nmore`));
    t.clock.advance(1 * SEC);
    await t.pass("em");
    expect(t.typed).toHaveLength(1);
    // The pointer names the first 8 ids and counts the rest, so it stays one short line.
    expect(t.typed[0]?.text).toBe(
      `devd: new messages ${ids.slice(0, 8).join(", ")} and 52 more from owner; run devd inbox`,
    );
    expect(t.store.pendingMessages([EM, "em"])).toHaveLength(60);
  });

  test("a second tick does not repeat an outstanding pointer", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    t.say("em");
    t.clock.advance(1 * SEC);
    await t.tick();
    t.clock.advance(1 * SEC);
    await t.tick();
    expect(t.typed).toHaveLength(1);
  });

  test("an outstanding pointer prevents repeat typing or recovery after the wake age", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    t.say("em");
    t.clock.advance(400 * SEC);
    t.state.reading = { quiet_s: 400, tool_running: false };
    for (let n = 0; n < 3; n++) await t.tick();
    expect(t.typed).toHaveLength(1);
    expect(t.resumes).toEqual([]);
    expect(t.store.wakesAfter(EM, 0)).toBe(0);
  });

  test("an idle EM whose pane reads a running tool still gets the pointer typed", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    t.say("em");
    t.clock.advance(400 * SEC);
    t.state.reading = { quiet_s: 400, tool_running: true };
    await t.pass("em");
    expect(t.typed).toHaveLength(1);
    expect(t.stops).toHaveLength(0);
    expect(t.resumes).toHaveLength(0);
    expect(t.store.wakesAfter(EM, 0)).toBe(0);
    expect(t.row(EM).idle_since).toBe(NOW);
  });

  test("an idle TL whose pane reads a running tool still gets the pointer typed", async () => {
    const t = setup();
    t.add(TL, "tl:p1", "tl");
    t.say("tl:p1");
    t.clock.advance(400 * SEC);
    t.state.reading = { quiet_s: 400, tool_running: true };
    await t.pass("tl:p1");
    expect(t.typed).toHaveLength(1);
    expect(t.resumes).toEqual([]);
  });

  test("an accepting session with no idle event gets a pointer while a background tool runs", async () => {
    const t = setup();
    t.add(EM, "em", "em", false);
    t.say("em");
    t.clock.advance(400 * SEC);
    t.state.reading = { quiet_s: 400, tool_running: true };
    await t.pass("em");
    expect(t.typed).toHaveLength(1);
    expect(t.resumes).toEqual([]);
    expect(t.store.wakesAfter(EM, 0)).toBe(0);
  });

  test("a running wait types nothing", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    t.say("em");
    waitLock(t.waitsDir, EM);
    await t.pass("em");
    expect(t.typed).toHaveLength(0);
  });

  test("a wait that ended or died does not count as running", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    t.say("em");
    writeFileSync(join(t.waitsDir, `${EM}.lock`), "");
    const id = t.store.pendingMessages(["em"])[0]?.id;
    await t.tick();
    if (id === undefined) throw new Error("no pending message");
    expect(t.store.ackMessages([id], ["em"]).ok).toBe(true);
    t.say("em", "second");
    // A second pointer waits for the spacing after the first.
    t.clock.advance(301 * SEC);
    writeFileSync(join(t.waitsDir, `${EM}.lock`), JSON.stringify({ pid: 2 ** 22 + 12345 }));
    await t.tick();
    expect(t.typed).toHaveLength(2);
  });

  test("a settled ask types nothing", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    t.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p1",
      to: "em",
      text: "which?",
    });
    t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "auto:em",
      to: "tl:p1",
      text: "this one",
    });
    await t.pass("em");
    expect(t.typed).toHaveLength(0);
  });

  test("a TL types once", async () => {
    const t = setup();
    t.add(TL, "tl:p1", "tl");
    t.say("tl:p1");
    t.clock.advance(1 * SEC);
    await t.pass("tl:p1");
    expect(t.typed).toHaveLength(1);
  });

  test("an idle Engineer gets a pointer", async () => {
    const t = setup();
    t.add(ENG, "eng:A-1", "engineer");
    t.say("eng:A-1");
    t.clock.advance(400 * SEC);
    await t.pass("eng:A-1");
    expect(t.typed).toHaveLength(1);
  });

  test("the pointer names the deliverable messages only", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    const m2 = t.say("em", "first");
    const m2b = t.say("em", "second");
    const m3 = t.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p1",
      to: "em",
      text: "settled one",
    });
    t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "auto:em",
      to: "tl:p1",
      text: "answer",
    });
    await t.pass("em");
    // The pointer names the deliverable messages; the settled ask is left out.
    const want = `devd: new messages ${m2}, ${m2b} from owner; run devd inbox`;
    expect(t.typed).toHaveLength(1);
    expect(t.typed[0]?.target).toBe(EM);
    expect(t.typed[0]?.text).toBe(want);
    expect(t.typed[0]?.text).not.toContain(`id ${m3},`);
    expect(t.typed[0]?.text).not.toContain("settled one");
  });

  test("no pending message, an acked message, a gone row and an unreadable pane type nothing", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    await t.pass("em");
    const id = t.say("em");
    t.store.ackMessages([id], ["em"]);
    await t.pass("em");
    expect(t.typed).toHaveLength(0);

    t.say("em");
    t.state.unreadable = true;
    const warnings = await t.pass("em");
    expect(t.typed).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    t.state.unreadable = false;

    t.store.recordSessionExit(EM, "done");
    await t.pass("em");
    expect(t.typed).toHaveLength(0);
  });

  test("a ready EM with no idle event gets one pointer without a restart", async () => {
    const t = setup();
    t.add(EM, "em", "em", false);
    t.say("em");
    t.clock.advance(299 * SEC);
    t.state.reading = { quiet_s: 400, tool_running: false };
    await t.pass("em");
    expect(await t.pass("em")).toEqual([]);
    expect(t.resumes).toEqual([]);
    expect(t.store.wakesAfter(EM, 0)).toBe(0);
    // Successful delivery gives the model fresh output; the fake pane must reflect it.
    t.state.reading = { quiet_s: 0, tool_running: true };
    t.clock.advance(2 * SEC);
    expect(await t.pass("em")).toEqual([]);
    expect(t.resumes).toEqual([]);
    expect(t.store.wakesAfter(EM, 0)).toBe(0);
    expect(t.typed).toHaveLength(1);
  });
});
