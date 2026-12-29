import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { CheckResult } from "../../../src/vcs/code-host.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "/srv/example";
const ONE = "a".repeat(40);
const TWO = "b".repeat(40);
const MIN = 60_000;

async function setup(results: (commit: string, interval: number) => readonly CheckResult[]) {
  const mod = await import("../../../src/ship/ci-failure.ts").catch(() => null);
  expect(mod?.watchPushed).toBeDefined();
  if (mod === null) throw new Error("the ci-failure module is missing");
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const pushedAt = clock.now();
  store.appendEvent("ship.pushed", { card: "A-1", commit: ONE, branch: "main", repo: REPO });
  store.appendEvent("ship.pushed", { card: "A-2", commit: TWO, branch: "main", repo: REPO });
  const reads: number[] = [];
  const pass = async () => {
    await mod.watchPushed(store, {
      repos: [REPO],
      now: clock.now(),
      read: async (_repo, commit) => {
        if (commit === ONE) reads.push(clock.now() - pushedAt);
        return commit === ONE
          ? results(commit, Math.floor((clock.now() - pushedAt) / (10 * MIN)))
          : [];
      },
      onError: (_, cause) => {
        throw cause;
      },
    });
  };
  const at = async (min: number) => {
    clock.advance(pushedAt + min * MIN - clock.now());
    await pass();
  };
  return { at, reads, store };
}

const result = (state: CheckResult["state"]): CheckResult => ({
  source: "check-run",
  id: 1,
  name: "ci",
  state,
  sha: ONE,
});

test("a commit of 10 minutes or less is read on every pass, also at exactly 10 minutes", async () => {
  const { at, reads } = await setup(() => [result("pending")]);
  for (const m of [1, 5, 10]) await at(m);
  expect(reads).toEqual([1 * MIN, 5 * MIN, 10 * MIN]);
});

test("a commit older than 10 minutes is read at most once per 10 minutes", async () => {
  const { at, reads } = await setup(() => [result("pending")]);
  for (const m of [11, 12, 13, 14, 15, 16]) await at(m);
  expect(reads).toHaveLength(1);
});

test("an old commit with a pending result is read in each later interval", async () => {
  const { at, reads } = await setup(() => [result("pending")]);
  for (let m = 11; m < 61; m += 2) await at(m);
  for (let i = 1; i <= 5; i++) {
    const inside = reads.filter((r) => r > i * 10 * MIN && r <= (i + 1) * 10 * MIN);
    expect(inside.length).toBeGreaterThanOrEqual(1);
  }
});

test("a failure after several pending intervals reaches only the card that pushed it", async () => {
  const { at, reads, store } = await setup((_, i) => [result(i >= 4 ? "failure" : "pending")]);
  for (let m = 11; m < 51; m += 2) await at(m);
  for (let i = 1; i <= 4; i++)
    expect(reads.some((r) => r > i * 10 * MIN && r <= (i + 1) * 10 * MIN)).toBe(true);
  expect(store.pendingMessages(["eng:A-1"])).toHaveLength(1);
  expect(store.pendingMessages(["eng:A-2"])).toEqual([]);
});
