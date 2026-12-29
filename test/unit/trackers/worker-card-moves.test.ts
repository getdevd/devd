import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { projectStages } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type HqStages, moveStage, sendStageToHq } from "../../../src/trackers/stage.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { HQ_SSH, HqWorld, SESSION_ENV } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A1 = LinearId.parse("A-1");
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

function localStore() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function fakeHq(failure: string | null = null) {
  const sent: { card: string; connection: string; from: string; to: string; cause: string }[] = [];
  const warnings: string[] = [];
  const hq: HqStages = {
    send: async (data) => {
      if (failure === null) sent.push(data);
      return failure;
    },
    warn: (line) => warnings.push(line),
  };
  return { hq, sent, warnings };
}

const keyless: Parameters<typeof moveStage>[1] = {
  name: "one",
  connection: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states: STATES },
  keyless: true,
};

describe("moveStage on a worker", () => {
  test("a stage HQ already moved past is kept, and the worker follows it", async () => {
    const store = localStore();
    const cache = { store, clock: new FakeClock(1_000) };
    const hq: HqStages = {
      send: async () => ({ held: "done" }),
      warn: () => {},
    };
    const moved = await moveStage(cache, keyless, A1, "in_review", "review", { hq });
    expect(moved.failure).toContain("HQ holds the stage done");
    expect(store.cardStage("A-1")).toBe("done");
    expect(store.cardTrackerRow("A-1")?.written_stage).toBe("done");
  });

  test("a worker keeps its stage and sends it to HQ once", async () => {
    const store = localStore();
    const h = fakeHq();
    const cache = { store, clock: new FakeClock(1_000) };
    await moveStage(cache, keyless, A1, "in_review", "review", { hq: h.hq });
    await moveStage(cache, keyless, A1, "in_review", "review", { hq: h.hq });
    expect(h.sent).toEqual([
      { card: "A-1", connection: "one", from: "todo", to: "in_review", cause: "review" },
    ]);
    expect(store.cardStage("A-1")).toBe("in_review");
    expect(store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
  });

  test("a failed send warns once, keeps the stage and the next call sends it", async () => {
    const store = localStore();
    const cache = { store, clock: new FakeClock(1_000) };
    const down = fakeHq("HQ is down");
    await moveStage(cache, keyless, A1, "in_review", "review", { hq: down.hq });
    expect(down.warnings).toHaveLength(1);
    expect(down.warnings[0]).toContain("HQ is down");
    expect(store.cardStage("A-1")).toBe("in_review");
    expect(store.cardTrackerRow("A-1")?.written_stage).toBeNull();

    const up = fakeHq();
    expect(await sendStageToHq(store, up.hq, "one", "A-1", "retry")).toBeNull();
    expect(up.sent).toHaveLength(1);
    expect(await sendStageToHq(store, up.hq, "one", "A-1", "retry")).toBeNull();
    expect(up.sent).toHaveLength(1);
  });

  test("a retry carries the stage the original move was made from", async () => {
    const store = localStore();
    const cache = { store, clock: new FakeClock(1_000) };
    store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "one" });
    await moveStage(cache, keyless, A1, "in_review", "review", { hq: fakeHq("HQ is down").hq });
    const up = fakeHq();
    expect(await sendStageToHq(store, up.hq, "one", "A-1", "retry")).toBeNull();
    expect(up.sent).toEqual([
      { card: "A-1", connection: "one", from: "in_progress", to: "in_review", cause: "retry" },
    ]);
  });

  test("the same command run again keeps the stage the first run was made from", async () => {
    const store = localStore();
    const cache = { store, clock: new FakeClock(1_000) };
    store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "one" });
    await moveStage(cache, keyless, A1, "in_review", "review", { hq: fakeHq("HQ is down").hq });
    const up = fakeHq();
    await moveStage(cache, keyless, A1, "in_review", "review", { hq: up.hq });
    expect(up.sent.map((d) => d.from)).toEqual(["in_progress"]);
  });

  test("without HQ or a key the stage is stored and nothing is sent", async () => {
    const store = localStore();
    const cache = { store, clock: new FakeClock(1_000) };
    const moved = await moveStage(cache, keyless, A1, "in_review", "review");
    expect(moved.failure).toBeNull();
    expect(store.cardStage("A-1")).toBe("in_review");
    expect(store.eventsOfKind("card.moved")).toHaveLength(1);
  });
});

describe("projectStages on a worker", () => {
  test("makes no tracker call and prints no key warning", async () => {
    const clock = new FakeClock(5_000);
    const world = new HqWorld(clock);
    const home = tempDir();
    mkdirSync(join(home, ".devd"), { recursive: true });
    const config = {
      connections: {
        one: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states: STATES },
      },
      projects: { devd: { repo: "/r/o/devd", connection: "one" } },
      hq: HQ_SSH,
    };
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error(store.error.kind);
    store.value.setCardStage("A-1", "todo", "in_review", "test", { connection: "one" });
    const tracker = new FakeTracker([{ id: "s1", name: "Todo" }]);
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...SESSION_ENV },
      cwd: "/nonexistent",
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({ one: tracker }).factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
      transport: world,
    };
    await projectStages(deps, store.value, "sessions");
    expect(err).not.toContain("KEY is not set");
    expect(tracker.calls).toHaveLength(0);
    expect(store.value.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
    expect(world.store((s) => s.cardStage("A-1"))).toBe("in_review");
    expect(world.store((s) => s.eventsOfKind("card.moved"))).toHaveLength(1);
  });
});
