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

const BODY =
  "# card\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n\n## No real run\n\nx\n";

/** A tracker that accepts the write, then shows Backlog on the next read, as a rule that writes Backlog back does. */
class StuckTracker extends FakeTracker {
  override async setState(id: Parameters<FakeTracker["setState"]>[0], stateId: string) {
    const done = await super.setState(id, stateId);
    if (stateId === "s-todo") await super.setState(id, "s-back");
    return done;
  }
}

function rig(stuck: boolean, parked: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = checkoutDir();
  writeFileSync(join(home, "linear.key"), "k\n");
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
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // devd stage Todo, written stage Backlog: the state the card is stuck in.
  store.setCardStage("w_A-1", "todo", "backlog", "seed");
  store.setWrittenStage("w_A-1", "backlog");
  store.setCardStage("w_A-1", "backlog", "todo", "seed");
  if (parked)
    store.appendEvent("card.parked", {
      card: "w_A-1",
      project: "p",
      reason: "owner hold",
      by: "owner",
      until: null,
    });
  const fake = new (stuck ? StuckTracker : FakeTracker)([
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "Backlog", "card one", BODY);
  const { factory } = fakeFactory({ c: fake });
  async function move() {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_LINEAR_KEY: "k" },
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
    const code = await main(["card", "move", "A-1", "ready", "--project", "p"], deps);
    return { code, out, err };
  }
  return { move, fake, store };
}

describe("devd card move ready reads the tracker back", () => {
  test("writes ready when the written stage is Backlog", async () => {
    const r = rig(false, false);
    const res = await r.move();
    expect(res.code).toBe(0);
    expect(r.fake.calls.some((c) => c.op === "setState")).toBe(true);
  });

  test("exits 1 naming both stages and the park state when the tracker reads Backlog", async () => {
    const free = await rig(true, false).move();
    expect(free.code).toBe(1);
    expect(free.err).toContain("A-1 is Todo in devd and Backlog in the tracker; parked: no");
    const held = await rig(true, true).move();
    expect(held.code).toBe(1);
    expect(held.err).toContain(
      "A-1 is Todo in devd and Backlog in the tracker; parked: yes, owner hold",
    );
  });

  test("exits 0 when the tracker reads ready, for a parked card too", async () => {
    expect((await rig(false, false).move()).code).toBe(0);
    expect((await rig(false, true).move()).code).toBe(0);
  });
});
