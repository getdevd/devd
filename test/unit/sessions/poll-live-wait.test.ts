import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { PaneReading, SessionRunner } from "../../../src/sessions/runner.ts";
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
  const state: { reading: PaneReading } = {
    reading: { quiet_s: 0, tool_running: false },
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
    activity: async () => ok(state.reading),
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
    store.insertSession({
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
  const say = (to: string, text = "hello") =>
    store.addMessage({ kind: "owner-line", type: "message", from: "owner", to, text });
  const pass = (address: string) => recoverFor(address, deps, {});
  return { clock, store, state, typed, resumes, stops, waitsDir, add, say, pass };
}

const waitLock = (dir: string, id: string) =>
  writeFileSync(join(dir, `${id}.lock`), JSON.stringify({ pid: process.pid, token: "t" }));

const kinds = (t: ReturnType<typeof setup>) =>
  ["session.exit", "session.auto-resume"].filter((k) => t.store.eventsOfKind(k).length > 0);

describe("devd poll leaves a live TL or EM with a running wait alone", () => {
  test("a live TL with a held wait lock gets no stop, resume or pointer", async () => {
    const t = setup();
    t.add(TL, "tl:p1", "tl");
    t.say("tl:p1");
    waitLock(t.waitsDir, TL);
    t.clock.advance(400 * SEC);
    await t.pass("tl:p1");
    expect(kinds(t)).toEqual([]);
    expect(t.stops).toEqual([]);
    expect(t.resumes).toEqual([]);
    expect(t.typed).toEqual([]);
  });

  test("a stale wait lock types one pointer and records no exit", async () => {
    const t = setup();
    t.add(TL, "tl:p1", "tl");
    t.say("tl:p1");
    writeFileSync(join(t.waitsDir, `${TL}.lock`), JSON.stringify({ pid: 2 ** 22 + 12345 }));
    t.clock.advance(400 * SEC);
    await t.pass("tl:p1");
    expect(t.typed).toHaveLength(1);
    expect(kinds(t)).toEqual([]);
    expect(t.stops).toEqual([]);
  });

  test("a live EM with a held wait lock gets no stop, resume or pointer", async () => {
    const t = setup();
    t.add(EM, "em", "em");
    t.say("em");
    waitLock(t.waitsDir, EM);
    t.clock.advance(400 * SEC);
    await t.pass("em");
    expect(kinds(t)).toEqual([]);
    expect(t.stops).toEqual([]);
    expect(t.resumes).toEqual([]);
    expect(t.typed).toEqual([]);
  });

  test("a stalled TL holding a live wait lock is still stopped and resumed", async () => {
    const t = setup();
    t.add(TL, "tl:p1", "tl", false);
    t.say("tl:p1");
    waitLock(t.waitsDir, TL);
    t.clock.advance(400 * SEC);
    t.state.reading = { quiet_s: 400, tool_running: false };
    await t.pass("tl:p1");
    expect(t.stops).toEqual([TL]);
    expect(t.resumes).toEqual([TL]);
    expect(t.typed).toEqual([]);
  });

  test("a gone TL with a pending message is resumed", async () => {
    const t = setup();
    t.add(TL, "tl:p1", "tl");
    t.say("tl:p1");
    t.store.recordSessionExit(TL, "done");
    await t.pass("tl:p1");
    expect(t.resumes).toEqual([TL]);
  });

  test("a live idle Engineer with a held wait lock is left to its inbox reader", async () => {
    const t = setup();
    t.add(ENG, "eng:A-1", "engineer");
    t.say("eng:A-1");
    waitLock(t.waitsDir, ENG);
    t.clock.advance(400 * SEC);
    await t.pass("eng:A-1");
    expect(t.stops).toEqual([]);
    expect(t.resumes).toEqual([]);
    expect(t.typed).toEqual([]);
  });
});
