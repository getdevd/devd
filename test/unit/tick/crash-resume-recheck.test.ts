/** A crash resume re-reads the stored session: a block with an open ask stops it. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const SID = "00000000-0000-4000-8000-000000000051";
const CARD = "A-51";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** When the stored session turns blocked with an open ask, relative to the scan row. */
type Flip = "never" | "before-rules" | "during-wake" | "park-during-wake" | "park-in-resume";

function world(flip: Flip, exitReason: "wall-time" | "stop" | null = null, unread = false) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: {
      slots: 2,
      ssh: { host: "h", user: "u", key: "/k" },
      provider: { kind: "gce", project: "g", zone: "z", instance: "i", account: "a" },
      repos: { p: ["/w1/p"] },
    },
  };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const dbPath = join(dir, "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  fake.put(CARD, "In Progress", "crashed");
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  insertOpen(store, {
    session_id: SID,
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: "h",
    cwd: "/w1/p-51",
    status: "running",
    started_at: START,
  });
  store.recordSessionExit(SID, exitReason);
  if (unread)
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: `eng:${CARD}`,
      text: "Continue the assigned work",
    });
  /** The stored session ended by a block and its Engineer asked the TL. */
  const block = () => {
    store.appendEvent("card.blocked", { card: CARD, session: SID, reason: "why" });
    const raw = new Database(dbPath);
    raw.run("UPDATE sessions SET exit_reason = 'blocked' WHERE session_id = ?", [SID]);
    raw.close();
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: `eng:${CARD}`,
      to: "tl:p",
      text: "q",
    });
  };
  const park = () =>
    recordPark(store, { card: CARD, project: "p", reason: "run elsewhere", by: "em", until: null });
  /** Parks at the next session read: after the wake, that read follows the rule's park check. */
  const parkAtNextRead = () => {
    const getSession = store.getSession.bind(store);
    store.getSession = (id) => {
      store.getSession = getSession;
      park();
      return getSession(id);
    };
  };
  if (flip === "before-rules") block();
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => {
      if (flip === "during-wake") block();
      if (flip === "park-in-resume") parkAtNextRead();
      if (flip === "park-during-wake")
        recordPark(store, {
          card: CARD,
          project: "p",
          reason: "run elsewhere",
          by: "em",
          until: null,
        });
      return { ok: true, value: undefined };
    },
  };
  const row = {
    project: "p",
    card_id: CARD,
    machine: "w1",
    attention: "gone",
    exit_reason: exitReason,
    blocked_reason: null,
    unread_count: Number(unread),
  };
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [row] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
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
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const tick = async () => {
    await produceRules("p", ctx);
    clock.advance(120_000);
  };
  const acts = () => store.eventsOfKind("tick.act").map((e) => e.data.action);
  return { tick, runner, acts, store };
}

describe("a crash resume re-reads the stored session", () => {
  test("a row whose exit is still a crash is resumed once", async () => {
    const w = world("never");
    await w.tick();
    await w.tick();
    expect(w.runner.resumes).toEqual([SID]);
    expect(w.acts()).toEqual(["resume"]);
  });

  test("a row stale before the pass, now blocked with an open ask, is not resumed", async () => {
    const w = world("before-rules");
    await w.tick();
    expect(w.runner.resumes).toEqual([]);
    expect(w.acts()).not.toContain("resume");
  });

  test("a session that turns blocked with an open ask during the wake is not resumed", async () => {
    const w = world("during-wake");
    await w.tick();
    expect(w.runner.resumes).toEqual([]);
    expect(w.acts()).not.toContain("resume");
  });
});

test("a card parked after the rule's last check, before the restart, is not resumed", async () => {
  const w = world("park-in-resume");
  await w.tick();
  expect(w.runner.resumes).toEqual([]);
  expect(w.acts()).not.toContain("resume");
  expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
});

test("a card parked during the wake is not resumed", async () => {
  const w = world("park-during-wake");
  await w.tick();
  expect(w.runner.resumes).toEqual([]);
  expect(w.acts()).not.toContain("resume");
});

describe("wall-time recovery with unread continuation", () => {
  test("resumes once and retains the unread parent message", async () => {
    const w = world("never", "wall-time", true);
    await w.tick();
    expect(w.runner.resumes).toEqual([SID]);
    expect(w.store.pendingMessages([`eng:${CARD}`, SID])).toHaveLength(1);
    w.store.recordSessionExit(SID, "wall-time");
    await w.tick();
    expect(w.runner.resumes).toEqual([SID]);
  });

  test("an explicit stop is not resumed for unread mail", async () => {
    const w = world("never", "stop", true);
    await w.tick();
    expect(w.runner.resumes).toEqual([]);
  });

  test("a stale wall-time row cannot resume a session now blocked on a question", async () => {
    const w = world("before-rules", "wall-time", true);
    await w.tick();
    expect(w.runner.resumes).toEqual([]);
  });
});
