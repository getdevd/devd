import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, RankKey } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { connectionOf, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { candidates } from "../../../src/tick/tl-wake.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A world with one free slot, rank keys `keys` and an optional focus epic. */
function world(keys: RankKey[], focusEpic?: string) {
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: {
      p: {
        repo: "/r",
        connection: "c",
        ...(focusEpic === undefined ? {} : { focus_epic: focusEpic }),
      },
    },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 1, ssh: { host: "w1", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
    rank: { keys },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const stop = (card: string, at: number) => {
    store.insertSession({
      session_id: `s-${card}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "gone",
      started_at: at,
    });
    store.appendEvent("session.exit", { session: `s-${card}`, at: NOW + at });
  };
  return { ctx, fake, stop };
}

async function picked(w: ReturnType<typeof world>): Promise<string[]> {
  const open = connectionOf(w.ctx, "p");
  if (open === null) throw new Error("no connection");
  // A base that does not know the `started` key throws; that is an empty pick, an assertion failure.
  const found = await candidates(w.ctx, open, ["w1"], "p").catch(() => null);
  return (found ?? []).map((p) => `${p.card}:${p.resume ? "resume" : "start"}`);
}

/** High In Progress A-1, Medium In Review A-2, Urgent ready A-3. */
function cases(w: ReturnType<typeof world>, progress = 2, review = 3) {
  w.fake.put("A-1", "In Progress", "p", "", { priority: progress });
  w.stop("A-1", 1);
  w.fake.put("A-2", "In Review", "r", "", { priority: review });
  w.stop("A-2", 2);
  w.fake.put("A-3", "Todo", "u", "", { priority: 1 });
}

describe("the lead pickup follows rank.keys", () => {
  test("started, priority, age picks High In Progress, Medium In Review, Urgent ready", async () => {
    const w = world(["started", "priority", "age"]);
    cases(w);
    expect(await picked(w)).toEqual(["A-1:resume", "A-2:resume", "A-3:start"]);
  });

  test("swapping the started priorities swaps the winner", async () => {
    const w = world(["started", "priority", "age"]);
    cases(w, 3, 2);
    expect((await picked(w))[0]).toBe("A-2:resume");
  });

  test("started cards come before the Urgent ready card whatever the keys say", async () => {
    const w = world(["priority", "started", "age"]);
    cases(w);
    expect(await picked(w)).toEqual(["A-1:resume", "A-2:resume", "A-3:start"]);
  });

  test("an epic focus drops cards that are not its children, and the epic", async () => {
    const w = world(["started", "priority", "age"], "A-50");
    w.fake.put("A-50", "In Progress", "epic");
    w.fake.put("A-1", "In Progress", "child", "", { priority: 3, parent: "A-50" });
    w.stop("A-1", 1);
    w.fake.put("A-2", "In Progress", "outside", "", { priority: 1 });
    w.stop("A-2", 2);
    w.fake.put("A-3", "Todo", "ready child", "", { priority: 2, parent: "A-50" });
    w.fake.put("A-4", "Todo", "ready outside", "", { priority: 1 });
    expect(await picked(w)).toEqual(["A-2:resume", "A-1:resume", "A-3:start"]);
  });
});
