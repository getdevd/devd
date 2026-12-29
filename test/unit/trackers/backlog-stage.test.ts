import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const KEY = "k";
const CARD = "A-1";
const TEXT = "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n";

/** A store, a fake Linear team and the real `devd card` command run as the owner. */
function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = checkoutDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, `${KEY}\n`);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "s-backlog", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo", type: "unstarted" },
    { id: "s-prog", name: "In Progress", type: "started" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: fake });
  /** A card at `stage` that devd last wrote as `stage`. */
  const seed = (stage: "backlog" | "todo", shown: string) => {
    fake.put("A-1", shown, "card one", TEXT, { projectId: "p" });
    // The seed is an assertion: a store with no backlog stage fails it, not a stray throw.
    expect(() => store.setCardStage(CARD, "todo", stage, "seed")).not.toThrow();
    store.setWrittenStage(CARD, stage);
  };
  async function move(to: "ready" | "backlog") {
    let err = "";
    let out = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_LINEAR_KEY: KEY },
      cwd: repo,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: new FakeReviewer(() => {
        throw new Error("never");
      }).factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main(["card", "move", "A-1", to, "--project", "p"], deps);
    return { code, err, out };
  }
  /** One poll's tracker read of the card, then its projection stage. */
  const poll = async () => {
    const stage = await import("../../../src/trackers/stage.ts");
    const cards = await import("../../../src/trackers/cards.ts");
    const open = cards.openConnection(
      JSON.parse(readConfig(home)),
      "p",
      { DEVD_TEST_LINEAR_KEY: KEY },
      factory,
    );
    if (!open.ok) throw new Error(open.error.kind);
    await cards.viewOfCard({ store, clock }, open.value, "A-1");
    return stage.applyStageProjections({
      store,
      clock,
      logger: { log: () => {} },
      config: JSON.parse(readConfig(home)),
      env: { DEVD_TEST_LINEAR_KEY: KEY },
      factory,
    });
  };
  const moved = () => store.eventsOfKind("card.moved").filter((e) => e.data.cause !== "seed");
  const drifts = () => store.eventsOfKind("card.drift");
  const sends = () => fake.calls.filter((c) => c.op === "setState");
  const shown = () => fake.cards.get("A-1")?.state.name;
  const engineer = () =>
    store.insertSession({
      session_id: "eng-1",
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  return { store, fake, seed, move, poll, moved, drifts, sends, shown, engineer };
}

function readConfig(home: string): string {
  return require("node:fs").readFileSync(join(home, ".devd", "config.json"), "utf8");
}

describe("the backlog is a stage", () => {
  test("card move ready takes a backlog card to todo and sends Todo", async () => {
    const r = rig();
    r.seed("backlog", "Backlog");
    const done = await r.move("ready");
    expect(done.err).toBe("");
    expect(done.code).toBe(0);
    expect(r.store.cardStage(CARD)).toBe("todo");
    expect(r.moved()).toHaveLength(1);
    expect(r.moved()[0]?.data).toMatchObject({ from: "backlog", state: "todo" });
    expect(r.shown()).toBe("Todo");
  });

  test("card move backlog takes a todo card to backlog; a repeat records nothing", async () => {
    const r = rig();
    r.seed("todo", "Todo");
    expect((await r.move("backlog")).code).toBe(0);
    expect(r.store.cardStage(CARD)).toBe("backlog");
    expect(r.moved()).toHaveLength(1);
    expect(r.shown()).toBe("Backlog");
    expect((await r.move("backlog")).code).toBe(0);
    expect(r.moved()).toHaveLength(1);
  });

  test("a card with a live Engineer session is refused", async () => {
    const r = rig();
    r.seed("todo", "Todo");
    r.engineer();
    const refused = await r.move("backlog");
    expect(refused.code).not.toBe(0);
    expect(r.store.cardStage(CARD)).toBe("todo");
    expect(r.moved()).toHaveLength(0);
  });
});

describe("a person's move between Backlog and Todo", () => {
  test("Todo for a stored backlog card is adopted with no drift and no send", async () => {
    const r = rig();
    r.seed("backlog", "Todo");
    await r.poll();
    expect(r.store.cardStage(CARD)).toBe("todo");
    expect(r.moved()).toHaveLength(1);
    expect(r.moved()[0]?.data).toMatchObject({ actor: "observed", cause: "observed-todo" });
    expect(r.drifts()).toHaveLength(0);
    expect(r.sends()).toHaveLength(0);
  });

  test("Backlog for a stored todo card is adopted the same way", async () => {
    const r = rig();
    r.seed("todo", "Backlog");
    await r.poll();
    expect(r.store.cardStage(CARD)).toBe("backlog");
    expect(r.moved()[0]?.data).toMatchObject({ actor: "observed", cause: "observed-backlog" });
    expect(r.drifts()).toHaveLength(0);
    expect(r.sends()).toHaveLength(0);
  });

  test("a live Engineer session keeps the stage and the drift handling", async () => {
    const cases: ["backlog" | "todo", string][] = [
      ["backlog", "Todo"],
      ["todo", "Backlog"],
    ];
    for (const [stage, shown] of cases) {
      const r = rig();
      r.seed(stage, shown);
      r.engineer();
      await r.poll();
      expect(r.store.cardStage(CARD)).toBe(stage);
      expect(r.moved()).toHaveLength(0);
      expect(r.drifts()).toHaveLength(1);
    }
  });

  test("other disagreements still record drift and keep the stage", async () => {
    const cases: ["backlog" | "todo", string][] = [
      ["todo", "Done"],
      ["backlog", "In Progress"],
    ];
    for (const [stage, shown] of cases) {
      const r = rig();
      r.seed(stage, shown);
      await r.poll();
      expect(r.store.cardStage(CARD)).toBe(stage);
      expect(r.drifts()).toHaveLength(1);
    }
  });
});

describe("the other disagreements", () => {
  test("a read that is not Backlog against Todo records drift and keeps the stage", () => {
    const cases: ["done" | "in_progress" | "todo", "todo" | "done" | "other"][] = [
      ["done", "todo"],
      ["in_progress", "done"],
      ["todo", "other"],
    ];
    for (const [written, observed] of cases) {
      const r = rig();
      r.store.setCardStage(CARD, "todo", written, "seed");
      r.store.setWrittenStage(CARD, written);
      r.store.observeCardStage(CARD, observed);
      expect(r.store.cardStage(CARD)).toBe(written);
      expect(r.drifts()).toHaveLength(1);
    }
  });
});
