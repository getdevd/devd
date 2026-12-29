import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { err, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import type { TrackerCardDetail, TrackerError } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

/** A tracker whose read of the cards in `broken` fails. */
class FlakyTracker extends FakeTracker {
  readonly broken = new Set<string>();
  override async card(
    id: Parameters<FakeTracker["card"]>[0],
  ): Promise<Result<TrackerCardDetail, TrackerError>> {
    if (this.broken.has(id)) return err({ kind: "request-failed", detail: "the read failed" });
    return super.card(id);
  }
}

/** A home with one project and a fake tracker; the step runs through the real `devd tick`. */
function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config = {
    claude_model: "claude-opus-5-5",
    machines: { hq: { slots: 4 } },
    maxEngineers: 4,
    connections: { c: CONN },
    projects: { p: { repo: "/r/a", connection: "c" } },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const tracker = new FlakyTracker(STATES);
  const { factory } = fakeFactory({ c: tracker });
  const never = async () => {
    throw new Error("no worker");
  };
  const ok = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        raiseCap: ok,
        spawn: ok,
        worker: { live: never, stopUnit: never },
        tell: ok,
      },
    },
  };
  /**
   * A card whose stored stage no read corrected; the tracker shows `shown`. With `bare` it has no
   * `card_tracker` row; else it has the row of the stage migration: the stage was sent, never observed.
   */
  const seed = (
    id: string,
    stored: "todo" | "in_progress" | "in_review",
    shown: string,
    bare = false,
  ) => {
    // A team key the poll does not list: only the backfill reads these old cards.
    tracker.put(id, shown, `card ${id}`, "", { project: "p", teamKey: "OLD" });
    db((s) => {
      s.setCardStage(`w_${id}`, "todo", stored, "seed", { connection: "c" });
      if (!bare) s.setWrittenStage(`w_${id}`, stored);
    });
    if (bare) {
      const raw = new Database(dbPath);
      raw.run("DELETE FROM card_tracker WHERE card = ?", [`w_${id}`]);
      raw.close();
    }
  };
  const tick = () => main(["tick"], deps);
  const stage = (id: string) => db((s) => s.cardStage(`w_${id}`));
  const row = (id: string) => db((s) => s.cardTrackerRow(`w_${id}`));
  const reads = (id: string) => tracker.calls.filter((c) => c.op === "card" && c.id === id).length;
  const writes = () => tracker.calls.filter((c) => c.op === "setState").length;
  const project = async () => {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      await applyStageProjections({
        store: opened.value,
        clock,
        logger: { log: () => {} },
        config: { ...config, connections: { c: { ...CONN } } },
        env: { K: "key" },
        factory,
      });
    } finally {
      opened.value.close();
    }
  };
  const report = () => db((s) => s.eventsOfKind("tick.stage-backfill")).map((e) => e.data);
  const logLines = () =>
    readFileSync(join(home, ".devd", "devd.log"), "utf8")
      .split("\n")
      .filter((l) => l.includes("stage backfill"));
  return { tracker, tick, seed, stage, row, reads, writes, project, report, logLines };
}

describe("the one-time stage backfill, run by the tick", () => {
  test("a Done or Canceled card takes that stage, an open card keeps its own, nothing is written", async () => {
    const w = world();
    w.seed("A-1", "todo", "Done", true);
    w.seed("A-2", "in_progress", "Canceled", true);
    w.seed("A-3", "in_review", "In Progress", true);
    w.seed("A-4", "todo", "In Review", true);
    for (const id of ["A-1", "A-2", "A-3", "A-4"]) expect(w.row(id)).toBeNull();
    await w.tick();
    expect(w.stage("A-1")).toBe("done");
    expect(w.stage("A-2")).toBe("canceled");
    expect(w.stage("A-3")).toBe("in_review");
    expect(w.stage("A-4")).toBe("todo");
    expect(["A-1", "A-2", "A-3", "A-4"].map((id) => w.reads(id))).toEqual([1, 1, 1, 1]);
    expect(["A-1", "A-2", "A-3", "A-4"].map((id) => w.row(id)?.observed_stage)).toEqual([
      "done",
      "canceled",
      "in_progress",
      "in_review",
    ]);
    expect(w.report().at(-1)).toMatchObject({
      read: ["w_A-1", "w_A-2", "w_A-3", "w_A-4"].sort(),
      done: true,
    });
    await w.project();
    expect(w.writes()).toBe(0);
    // Nothing is read again once the step reported done.
    await w.tick();
    expect(["A-1", "A-2", "A-3", "A-4"].map((id) => w.reads(id))).toEqual([1, 1, 1, 1]);
  });

  test("a read that fails leaves its card eligible; the next pass sets it and reports done", async () => {
    const w = world();
    for (const id of ["A-1", "A-2", "A-3"]) w.seed(id, "todo", "Done");
    w.tracker.broken.add("A-2");
    await w.tick();
    expect(w.stage("A-1")).toBe("done");
    expect(w.stage("A-2")).toBe("todo");
    expect(w.stage("A-3")).toBe("done");
    expect(w.report().at(-1)).toMatchObject({ failed: ["w_A-2"], done: false });
    expect(w.logLines()).toHaveLength(1);
    w.tracker.broken.clear();
    await w.tick();
    expect(w.stage("A-2")).toBe("done");
    expect(w.report().at(-1)).toMatchObject({ read: ["w_A-2"], failed: [], done: true });
  });

  test("at most 50 cards are read in one pass", async () => {
    const w = world();
    for (let n = 1; n <= 60; n++) w.seed(`A-${n}`, "todo", "Done");
    await w.tick();
    expect(w.report().at(-1)).toMatchObject({ eligible: 60, left: 10, done: false });
    await w.tick();
    expect(w.report().at(-1)).toMatchObject({ left: 0, done: true });
  });
});
