import { describe, expect, test } from "bun:test";
import { TickCallError } from "../../../src/tick/calls.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const INSTALLED = { name: "devd", installed: true };
const MIN = 60_000;

type Answer = "unknown" | "no" | "yes";

/** A world whose installed-version read answers as `answer.now` says. */
const reads = { count: 0 };

function installedWorld(
  answer: { now: Answer },
  ids: { card: string; project: string } = { card: "A-1", project: "p" },
) {
  const w = world(C1, INSTALLED, undefined, ids, {
    inTag: async (_repo, _version, commits) => {
      reads.count++;
      if (answer.now === "unknown") throw new Error("git merge-base: lookup failed");
      return answer.now === "yes" ? commits : [];
    },
  });
  w.engineer();
  w.land(C1);
  return w;
}

/** The unknown read is the blocker of the card for its TL: no message goes to the EM. */
const toldEm = (w: ReturnType<typeof world>) => w.store.listBlockers().map((b) => [b.detail]);

describe("verifyLanded: an unknown deploy read", () => {
  test("reads each pass for 20 minutes, then tells the EM once and keeps waiting", async () => {
    const answer: { now: Answer } = { now: "unknown" };
    const w = installedWorld(answer);
    reads.count = 0;
    const readAt: number[] = [];
    for (let t = 0; t <= 25; t++) {
      const before = reads.count;
      await w.run();
      if (reads.count > before) readAt.push(w.clock.now());
      w.clock.advance(MIN);
    }
    expect(readAt.length).toBe(26);
    for (let i = 1; i < readAt.length; i++)
      expect((readAt[i] ?? 0) - (readAt[i - 1] ?? 0)).toBeLessThanOrEqual(2 * MIN);
    expect(toldEm(w)).toHaveLength(1);
    const text = toldEm(w)[0]?.join(" ") ?? "";
    expect(text).toContain("A-1");
    expect(text).toContain(C1);
    expect(text).toContain("git merge-base: lookup failed");
    expect(w.store.cardEventsOfKind("A-1", "verify.unknown-told")).toHaveLength(1);
    expect(w.spawned).toHaveLength(0);
  });

  test("no tell before the bound", async () => {
    const w = installedWorld({ now: "unknown" });
    for (let t = 0; t < 19; t++) {
      await w.run();
      w.clock.advance(MIN);
    }
    expect(toldEm(w)).toHaveLength(0);
  });

  test("a no read keeps the wait and tells nobody; a yes read starts the verifier", async () => {
    const answer: { now: Answer } = { now: "no" };
    const w = installedWorld(answer);
    for (let t = 0; t < 30; t++) {
      await w.run();
      w.clock.advance(MIN);
    }
    expect(w.told).toHaveLength(0);
    expect(w.spawned).toHaveLength(0);
    answer.now = "yes";
    await w.run();
    expect(w.spawned).toHaveLength(1);
  });

  test("unknown and then yes starts the verifier with no tell", async () => {
    const answer: { now: Answer } = { now: "unknown" };
    const w = installedWorld(answer);
    for (let t = 0; t < 5; t++) {
      await w.run();
      w.clock.advance(MIN);
    }
    answer.now = "yes";
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(w.told).toHaveLength(0);
  });

  test("the rule depends on the answer only: a second card and project act the same", async () => {
    const outcome = async (ids: { card: string; project: string }) => {
      const w = installedWorld({ now: "unknown" }, ids);
      for (let t = 0; t < 22; t++) {
        await w.run();
        w.clock.advance(MIN);
      }
      return [toldEm(w).length, w.spawned.length];
    };
    const one = await outcome({ card: "A-1", project: "p" });
    const two = await outcome({ card: "Z-77", project: "other" });
    expect(two).toEqual(one);
    expect(one).toEqual([1, 0]);
  });

  test("a read that the pass budget cancelled is no answer: not unknown, no tell, the next pass reads", async () => {
    let budget = false;
    const w = world(C1, INSTALLED, undefined, undefined, {
      inTag: async (_repo, _version, commits) => {
        if (budget) throw new TickCallError("inTag: the pass budget has ended", true);
        return commits;
      },
    });
    w.engineer();
    w.land(C1);
    budget = true;
    for (let t = 0; t < 30; t++) {
      await w.run();
      w.clock.advance(MIN);
    }
    expect(w.told).toHaveLength(0);
    expect(w.spawned).toHaveLength(0);
    expect(w.store.cardEventsOfKind("A-1", "verify.unknown-read")).toHaveLength(0);
    expect(w.errors().join("\n")).not.toContain("unknown");
    budget = false;
    await w.run();
    expect(w.spawned).toHaveLength(1);
  });

  test("a web version page that cannot be read does not start the EM alarm", async () => {
    const w = world(null);
    w.engineer();
    w.land(C1);
    for (let t = 0; t < 25; t++) {
      await w.run();
      w.clock.advance(MIN);
    }
    expect(w.store.cardEventsOfKind("A-1", "verify.unknown-read")).toHaveLength(0);
    expect(w.told.filter((t) => t[1] === "em")).toHaveLength(0);
  });
});
