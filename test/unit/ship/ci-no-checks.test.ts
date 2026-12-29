import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { CheckResult } from "../../../src/vcs/code-host.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "/srv/example";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const sha = (n: number) => n.toString(16).padStart(40, "0");

async function setup() {
  const mod = await import("../../../src/ship/ci-failure.ts").catch(() => null);
  expect(mod?.watchPushed).toBeDefined();
  if (mod === null) throw new Error("the ci-failure module is missing");
  const clock = new FakeClock(10 * DAY);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const reads: string[] = [];
  const pass = async (results: (commit: string) => readonly CheckResult[]) =>
    mod.watchPushed(store, {
      repos: [REPO],
      now: clock.now(),
      read: async (_repo, commit) => {
        reads.push(commit);
        return results(commit);
      },
      onError: (_, cause) => {
        throw cause;
      },
    });
  return { clock, store, reads, pass };
}

test("a commit with no check at all is read hourly after its first hour, then stops after a day", async () => {
  const { clock, store, reads, pass } = await setup();
  store.appendEvent("ship.pushed", { card: "A-1", commit: sha(1), branch: "m", repo: REPO });
  const readsBy = async (hours: number) => {
    for (let i = 0; i < hours * 6; i++) {
      await pass(() => []);
      clock.advance(10 * MIN);
    }
    return reads.length;
  };
  // Every 10 minutes for the first hour (7 reads, 0 to 60 min), then once per hour.
  expect(await readsBy(2)).toBe(7);
  // Hourly reads follow, then the first read past 24 h finds no check and ends them.
  expect(await readsBy(23)).toBe(30);
  const final = await readsBy(2);
  expect(final).toBe(31);
  // The commit is final: two more days make no read.
  expect(await readsBy(48)).toBe(final);
});

test("60 young and 60 old commits without checks make under 300 reads in an hour", async () => {
  const { clock, store, reads, pass } = await setup();
  for (let i = 1; i <= 60; i++) {
    store.appendEvent("ship.pushed", { card: `A-${i}`, commit: sha(i), branch: "m", repo: REPO });
  }
  clock.advance(2 * DAY);
  for (let i = 61; i <= 120; i++) {
    store.appendEvent("ship.pushed", { card: `A-${i}`, commit: sha(i), branch: "m", repo: REPO });
  }
  // Commits 1-60 are 2 days old now; 61-120 are young. The newest commit has a failed check.
  const failed = (commit: string): CheckResult[] =>
    commit === sha(120)
      ? [{ source: "check-run", id: 7, name: "ci", state: "failure", sha: commit }]
      : [];
  for (let i = 0; i < 6; i++) {
    await pass(failed);
    clock.advance(10 * MIN);
  }
  expect(reads.length).toBeLessThan(300);
  expect(store.pendingMessages(["eng:A-120"]).length).toBe(1);
});
