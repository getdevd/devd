import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_000_000_000;
const SEC = 1000;
const ENG = "00000000-0000-4000-8000-000000000003";
const DRAFT = "prompt holds a draft (pane capture: x)";

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

function setup(role: "engineer" | "tl", project: string | null) {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const waitsDir = join(tempDir(), "waits");
  mkdirSync(waitsDir, { recursive: true });
  const pane: { draft: string | null; refusal: string | null } = {
    draft: "retry the review",
    refusal: null,
  };
  const calls: string[] = [];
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
    stop: async () => ok("stopped"),
    resume: async () => err({ kind: "status-failed", detail: "no resume" }),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
  };
  const deps: LifecycleDeps = {
    store,
    runner,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir,
    typeInto: async (_row, text) => {
      calls.push(text);
      if (pane.refusal !== null) return pane.refusal;
      if (pane.draft !== null) return DRAFT;
      return null;
    },
  };
  insertOpen(store, {
    session_id: ENG,
    name: role === "tl" ? `tl:${project ?? "p"}` : "eng:A-1",
    role,
    card_id: role === "engineer" ? "A-1" : null,
    project,
    machine: "hq",
    runtime: "fake",
    handle: ENG,
    cwd: tempDir(),
    status: "running",
    started_at: NOW - 1000 * SEC,
  });
  store.setIdleSince(ENG, NOW);
  const row = () => {
    const r = store.getSession(ENG);
    if (r === null) throw new Error("no row");
    return r;
  };
  let said = 0;
  const say = () =>
    store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: row().name,
      text: `hello${++said}`,
    });
  const pass = () => recoverFor(row().name, deps, {});
  const told = (to: string) =>
    store.pendingMessages([to]).filter((m) => m.text.includes("unsent draft"));
  const events = () => store.eventsOfKind("message.draft-told");
  return { store, pane, calls, say, pass, told, events, row, clock };
}

describe("a draft refusal is told to the parent once", () => {
  test("one tell and one event name the session and the newest id", async () => {
    const t = setup("engineer", "p1");
    t.say();
    const newest = t.say();
    await t.pass();
    const tells = t.told("tl:p1");
    expect(tells).toHaveLength(1);
    expect(tells[0]?.text).toContain("eng:A-1");
    expect(tells[0]?.text).toContain(`message ${newest}`);
    expect(t.events()).toHaveLength(1);
    expect(t.events()[0]?.data.message).toBe(newest);
  });

  test("a repeat adds nothing; a newer id adds a new tell and event", async () => {
    const t = setup("engineer", "p1");
    t.say();
    await t.pass();
    await t.pass();
    expect(t.told("tl:p1")).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
    const newer = t.say();
    await t.pass();
    expect(t.told("tl:p1")).toHaveLength(2);
    expect(t.events().map((e) => e.data.message)).toContain(newer);
    expect(t.events()).toHaveLength(2);
  });

  test("nothing is typed after the refusal and the draft stays", async () => {
    const t = setup("engineer", "p1");
    t.say();
    await t.pass();
    expect(t.calls).toHaveLength(1);
    expect(t.pane.draft).toBe("retry the review");
  });

  test("another refusal text stores no draft tell", async () => {
    const t = setup("engineer", "p1");
    t.pane.refusal = "session is busy";
    t.say();
    await t.pass();
    expect(t.told("tl:p1")).toHaveLength(0);
    expect(t.events()).toHaveLength(0);
  });

  test("an Engineer with no project tells the owner", async () => {
    const t = setup("engineer", null);
    t.say();
    await t.pass();
    expect(t.told("em")).toHaveLength(1);
  });

  test("a TL row tells the owner when no EM runs", async () => {
    const t = setup("tl", "p1");
    t.say();
    await t.pass();
    expect(t.told("em")).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
  });

  test("a TL row tells the EM when one runs", async () => {
    const t = setup("tl", "p1");
    insertOpen(t.store, {
      session_id: "00000000-0000-4000-8000-000000000001",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "em",
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 1000 * SEC,
    });
    t.say();
    await t.pass();
    expect(t.told("em")).toHaveLength(1);
    expect(t.told("owner")).toHaveLength(0);
  });

  test("when the draft is gone the next pass types the pointer for the oldest id", async () => {
    const t = setup("engineer", "p1");
    const id = t.say();
    await t.pass();
    t.say();
    t.pane.draft = null;
    await t.pass();
    expect(t.calls).toHaveLength(2);
    // The pointer names every pending message, the oldest first.
    expect(t.calls[1]).toContain(`messages ${id}, `);
  });
});
