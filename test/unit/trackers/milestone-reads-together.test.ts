import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { listCards, openConnection, readOpenCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Ready", in_progress: "Doing", in_review: "Review", done: "Done" },
};

const PROJECTS = ["P1", "P2", "P3", "P4", "P5"];
type Answer = Awaited<ReturnType<FakeTracker["openMilestones"]>>;

/**
 * Ready cards in 5 projects, two per project: one in the current milestone of its project and one
 * in a later milestone. Each `openMilestones` read waits until the test releases it.
 */
function setup() {
  const fake = new FakeTracker([
    { id: "s-ready", name: "Ready" },
    { id: "s-doing", name: "Doing" },
    { id: "s-review", name: "Review" },
    { id: "s-done", name: "Done" },
  ]);
  PROJECTS.forEach((p, i) => {
    const at = (id: string, milestone: string, order: number, created: number) =>
      fake.put(id, "Ready", "t", "", {
        project: p,
        projectId: p,
        milestone,
        milestoneOrder: order,
        createdAt: created,
      });
    at(`A-${i + 1}0`, `${p}-now`, 1, 500 - i);
    at(`A-${i + 1}1`, `${p}-later`, 2, 100 + i);
  });
  const gates = new Map<string, (r: Answer) => void>();
  let open = 0;
  let peak = 0;
  const reads: string[] = [];
  fake.openMilestones = (projectId: string) => {
    reads.push(projectId);
    open++;
    peak = Math.max(peak, open);
    return new Promise((resolve) => {
      gates.set(projectId, (r) => {
        open--;
        resolve(r);
      });
    });
  };
  const config: Config = {
    connections: { c: connection },
    projects: { p: { repo: "r", connection: "c" } },
  };
  const opened = openConnection(config, "p", { K: "key" }, fakeFactory({ c: fake }).factory);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { open: opened.value, gates, reads, peak: () => peak };
}

const answer = (project: string): Answer =>
  ok([
    { id: `${project}-1`, name: `${project}-now`, sortOrder: 1 },
    { id: `${project}-2`, name: `${project}-later`, sortOrder: 2 },
  ]);

function cache() {
  const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  return { store: store.value, clock: new FakeClock() };
}

/** Lets the reads that can start without an answer start. */
async function settle() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

type Run<T> = { result: T; together: number; reads: string[] };

/**
 * Runs `use` against a tracker whose reads wait for the test. After the reads that can start have
 * started, it releases the open ones in `order`, as often as needed (a reader that waits for each
 * answer opens the next read only after one), within a bound of rounds.
 */
async function run<T>(
  order: string[],
  use: (open: ReturnType<typeof setup>["open"], c: ReturnType<typeof cache>) => Promise<T>,
  failing: Record<string, string> = {},
): Promise<Run<T>> {
  const s = setup();
  const c = cache();
  try {
    let done = false;
    const pending = use(s.open, c).finally(() => {
      done = true;
    });
    await settle();
    const together = s.peak();
    const released = new Set<string>();
    for (let round = 0; !done; round++) {
      if (round > 20) throw new Error("the reads did not finish after 20 rounds of releases");
      for (const p of order) {
        const gate = s.gates.get(p);
        if (gate === undefined || released.has(p)) continue;
        released.add(p);
        const bad = failing[p];
        gate(bad === undefined ? answer(p) : err({ kind: "request-failed", detail: bad }));
      }
      await settle();
    }
    return { result: await pending, together, reads: s.reads };
  } finally {
    for (const [p, gate] of s.gates) gate(answer(p));
    c.store.close();
  }
}

const readyList = (open: ReturnType<typeof setup>["open"], c: ReturnType<typeof cache>) =>
  listCards(c, open, true);

describe("the milestone reads of a ready list", () => {
  test("all reads are open together, once per project, whatever the answer order", async () => {
    const forward = await run(PROJECTS, readyList);
    const reverse = await run([...PROJECTS].reverse(), readyList);
    for (const r of [forward, reverse]) {
      expect(r.together).toBe(5);
      expect([...r.reads].sort()).toEqual(PROJECTS);
    }
    expect(forward.result.ok && reverse.result.ok).toBe(true);
    if (!forward.result.ok || !reverse.result.ok) return;
    const ids = (v: typeof forward.result.value) => v.map((card) => card.id);
    expect(ids(forward.result.value)).toEqual([
      "A-50",
      "A-40",
      "A-30",
      "A-20",
      "A-10",
      "A-11",
      "A-21",
      "A-31",
      "A-41",
      "A-51",
    ]);
    expect(ids(reverse.result.value)).toEqual(ids(forward.result.value));
  });

  test("the error is the one of the first project in card order, not the first to fail", async () => {
    const { result, together } = await run(["P4", "P2", "P1", "P3", "P5"], readyList, {
      P2: "second failed",
      P4: "fourth failed",
    });
    expect(together).toBe(5);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(JSON.stringify(result.error)).toContain("second failed");
  });

  test("a project read earlier in the same call is not read again", async () => {
    const { result, reads } = await run(PROJECTS, async (open, c) => {
      const read = await readOpenCards(c, open);
      if (!read.ok) return read;
      // Two views reach the milestones of the same five projects: the second reuses the reads.
      const ids = PROJECTS.map((_, i) => `A-${i + 1}0`);
      const first = await read.value.order(ids);
      if (!first.ok) return first;
      return read.value.order(ids.slice(0, 3));
    });
    expect(result.ok).toBe(true);
    expect([...reads].sort()).toEqual(PROJECTS);
  });
});
