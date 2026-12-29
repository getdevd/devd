/** A parent card closes when every child is Done or canceled in devd's own stage. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardStage } from "../../../src/core/card-stage.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { cardKey } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { specPass, VALID_CARD_TEXT } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const key = (id: string) => cardKey("w", id);

function world() {
  const dir = tempDir();
  writeFileSync(join(dir, "linear.key"), "key\n");
  const config: Config = {
    linear: { key_file: join(dir, "linear.key") },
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
    machines: { hq: { slots: 4 } },
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
    { id: "s-canceled", name: "Canceled", type: "canceled" },
  ]);
  const local = new StubRunner();
  const machines: NonNullable<Config["machines"]> = { hq: { slots: 4 } };
  const life: LifecycleDeps = {
    store,
    clock,
    runner: addLiveTl(store, ["p"], clock.now()),
    runnerFor: () => local,
    machines,
    maxEngineers: 4,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
  };
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      worker: {
        live: async () =>
          ok({
            result: "ok",
            sessions: [],
            foreign: [],
            load1: 0,
            cores: 1,
            box: { n: 0, cap: 9 },
          }),
        stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  /** A child: its tracker state, and its stage in devd. */
  const child = (id: string, parent: string, tracker: string, stage: CardStage) => {
    fake.put(id, tracker, `child ${id}`, "Do it.", { parent });
    fake.updatedAt.set(id, START);
    if (stage !== "todo") store.setCardStage(key(id), "todo", stage, "test");
  };
  /** The parent in Todo, with text and a spec review that a start would admit. */
  const epic = () => {
    fake.put("A-1", "Todo", "parent", VALID_CARD_TEXT);
    specPass(store, "A-1", VALID_CARD_TEXT, "parent");
  };
  const moves = (id: string) => store.cardEventsOfKind(id, "card.moved");
  const writes = (id: string) =>
    fake.calls.filter((c) => c.op === "setState" && c.id === id).length;
  return { ctx, fake, store, child, epic, moves, writes };
}

describe("a parent closes with its children", () => {
  test("3 Done children: Done once, naming the children, one tracker write, then quiet", async () => {
    const w = world();
    w.epic();
    for (const id of ["A-2", "A-3", "A-4"]) w.child(id, "A-1", "Done", "done");
    await produceRules("p", w.ctx);
    expect(w.store.cardStage(key("A-1"))).toBe("done");
    expect(w.moves("A-1")).toHaveLength(1);
    expect(w.moves("A-1")[0]?.data.children).toBe("A-2,A-3,A-4");
    expect(w.writes("A-1")).toBe(1);
    await produceRules("p", w.ctx);
    expect(w.moves("A-1")).toHaveLength(1);
    expect(w.writes("A-1")).toBe(1);
  });

  test("2 Done and 1 open child: the parent stays open", async () => {
    const w = world();
    w.epic();
    w.child("A-2", "A-1", "Done", "done");
    w.child("A-3", "A-1", "Done", "done");
    w.child("A-4", "A-1", "In Progress", "in_progress");
    await produceRules("p", w.ctx);
    expect(w.store.cardStage(key("A-1"))).toBe("todo");
    expect(w.moves("A-1")).toHaveLength(0);
  });

  test("Done and canceled children: Done", async () => {
    const w = world();
    w.epic();
    w.child("A-2", "A-1", "Done", "done");
    w.child("A-3", "A-1", "Canceled", "canceled");
    await produceRules("p", w.ctx);
    expect(w.store.cardStage(key("A-1"))).toBe("done");
  });

  test("only canceled children: canceled, not Done", async () => {
    const w = world();
    w.epic();
    w.child("A-2", "A-1", "Canceled", "canceled");
    w.child("A-3", "A-1", "Canceled", "canceled");
    await produceRules("p", w.ctx);
    expect(w.store.cardStage(key("A-1"))).toBe("canceled");
  });

  test("3 children Done in the tracker but one open in devd: the parent stays open", async () => {
    const w = world();
    w.epic();
    w.child("A-2", "A-1", "Done", "done");
    w.child("A-3", "A-1", "Done", "done");
    w.child("A-4", "A-1", "Done", "in_progress");
    await produceRules("p", w.ctx);
    expect(w.store.cardStage(key("A-1"))).toBe("todo");
    expect(w.writes("A-1")).toBe(0);
  });

  test("a child closed long ago still counts", async () => {
    const w = world();
    w.epic();
    w.child("A-2", "A-1", "Done", "done");
    w.fake.updatedAt.set("A-2", 1);
    await produceRules("p", w.ctx);
    expect(w.store.cardStage(key("A-1"))).toBe("done");
  });

  test("a parent Done in the tracker but open in devd takes the Done stage", async () => {
    const w = world();
    w.fake.put("A-1", "Done", "parent", "An epic.");
    w.fake.updatedAt.set("A-1", START);
    w.child("A-2", "A-1", "Done", "done");
    await produceRules("p", w.ctx);
    expect(w.store.cardStage(key("A-1"))).toBe("done");
  });
});
