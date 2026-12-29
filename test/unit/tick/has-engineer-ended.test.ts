/** A Todo card whose Engineer ended with the card done starts again; any other row holds the card. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { SessionLevel, SessionSubstate } from "../../../src/core/session-state.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { fillSlots, hasEngineer, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const OK = { exitCode: 0, stdout: "", stderr: "" };

const levelOf = (r: SessionSubstate): SessionLevel =>
  r === "done" || r === "card-closed"
    ? "ended"
    : r === "waiting" || r === "unreachable"
      ? "running"
      : "stopped";

/** One real fill pass over a Todo card with a spec PASS, a free slot and the given Engineer rows. */
function rig(rows: readonly (SessionSubstate | "old-act" | "new-act")[]) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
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
    projects: { p: { repo: "/r/p", connection: "c" } },
    tick: { auto_spawn: true },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 9, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "Todo", "card A-1");
  seedSpecState(store, "A-1", "PASS");
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "tl-p",
    cwd: "/unused",
    status: "running",
    started_at: START,
    secret_hash: "a".repeat(64),
  });
  let n = 0;
  const act = () =>
    store.appendEvent("tick.act", { action: "spawn", key: "spawn:A-1", card: "A-1" });
  for (const r of rows) {
    clock.advance(1000);
    if (r === "old-act" || r === "new-act") {
      act();
      continue;
    }
    n += 1;
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: "/w1",
      status: "running",
      started_at: clock.now(),
    });
    if (r === "active") continue;
    const row = store.getSession(id);
    if (row === null) throw new Error("no row");
    clock.advance(1000);
    store.moveSession(id, row.seq, levelOf(r), r, "test");
  }
  clock.advance(1000);
  const spawned: string[] = [];
  const runner: SessionRunner = new StubRunner();
  runner.probeLive = async () => ok(true);
  const { factory } = fakeFactory({ c: fake });
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock, runner },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return OK;
      },
    },
    tell: async () => OK,
  };
  return {
    store,
    spawned,
    pass: () => fillSlots(ctx, "p"),
    reason: () => store.latestNotStarted("p", ["A-1"]).get("A-1")?.reason,
  };
}

describe("a Todo card whose Engineer ended", () => {
  test("C1: starts once and is not refused as `engineer`", async () => {
    const r = rig(["old-act", "done"]);
    expect(hasEngineer(r, "A-1")).toBe(false);
    await r.pass();
    expect(r.spawned).toEqual(["A-1"]);
    expect(r.reason()).not.toBe("engineer");
  });

  test("C1: a card-closed row starts too", async () => {
    const r = rig(["old-act", "card-closed"]);
    await r.pass();
    expect(r.spawned).toEqual(["A-1"]);
  });

  const held: SessionSubstate[] = [
    "active",
    "waiting",
    "unreachable",
    "wait",
    "idle",
    "limit",
    "person",
    "finished",
  ];
  for (const sub of held)
    test(`C2: a ${sub} row holds the card`, async () => {
      const r = rig([sub]);
      await r.pass();
      expect(r.spawned).toEqual([]);
      // A running row is counted by the slot logic and gets no reason row; the others get `engineer`.
      if (!["active", "waiting", "unreachable"].includes(sub)) expect(r.reason()).toBe("engineer");
    });

  test("C2: one ended and one running row hold the card", async () => {
    const r = rig(["done", "active"]);
    await r.pass();
    expect(r.spawned).toEqual([]);
  });

  test("C2: an ended row with a newer spawn act holds the card", async () => {
    const r = rig(["done", "new-act"]);
    await r.pass();
    expect(r.spawned).toEqual([]);
    expect(r.reason()).toBe("engineer");
  });

  test("C2: a spawn act with no row still holds the card", async () => {
    const r = rig(["old-act"]);
    await r.pass();
    expect(r.spawned).toEqual([]);
  });

  test("a landed card waits for its Done move; a move back to todo after the end reopens it", () => {
    const r = rig(["done"]);
    r.store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
    expect(hasEngineer(r, "A-1")).toBe(true);
    r.store.appendEvent("card.moved", {
      card: "A-1",
      state: "todo",
      from: "done",
      cause: "reopen",
    });
    expect(hasEngineer(r, "A-1")).toBe(false);
  });
});
