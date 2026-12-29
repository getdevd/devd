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

const result = (state: CheckResult["state"], commit: string): CheckResult => ({
  source: "check-run",
  id: 1,
  name: "ci",
  state,
  sha: commit,
});

async function setup(state: CheckResult["state"], commits = 1) {
  const mod = await import("../../../src/ship/ci-failure.ts").catch(() => null);
  expect(mod?.watchPushed).toBeDefined();
  if (mod === null) throw new Error("the ci-failure module is missing");
  const clock = new FakeClock(10 * DAY);
  const path = join(tempDir(), "devd.db");
  const open = () => {
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  };
  let store = open();
  const pushedAt = clock.now();
  for (let i = 1; i <= commits; i++) {
    store.appendEvent("ship.pushed", { card: `A-${i}`, commit: sha(i), branch: "m", repo: REPO });
    clock.advance(1);
  }
  const reads: string[] = [];
  const pass = async () => {
    reads.length = 0;
    await mod.watchPushed(store, {
      repos: [REPO],
      now: clock.now(),
      read: async (_repo, commit) => {
        reads.push(commit);
        return [result(state, commit)];
      },
      onError: (_, cause) => {
        throw cause;
      },
    });
    return reads.length;
  };
  const to = (ms: number) => clock.advance(pushedAt + ms - clock.now());
  return {
    pass,
    to,
    reads,
    reopen: () => {
      store.close();
      store = open();
    },
    store: () => store,
  };
}

test("a commit with all checks finished is read once in 5 passes and its failure sent once", async () => {
  const w = await setup("failure");
  const counts: number[] = [];
  for (let i = 1; i <= 5; i++) {
    w.to(i * 10 * MIN);
    counts.push(await w.pass());
  }
  expect(counts).toEqual([1, 0, 0, 0, 0]);
  expect(w.store().pendingMessages(["eng:A-1"])).toHaveLength(1);
});

test("a pending commit is read on each pass while young and once per 10 minutes later", async () => {
  const w = await setup("pending");
  const counts: number[] = [];
  for (const m of [1, 4, 9, 10, 12, 15, 21, 22]) {
    w.to(m * MIN);
    counts.push(await w.pass());
  }
  expect(counts).toEqual([1, 1, 1, 1, 0, 0, 1, 0]);
});

test("a pending commit of 2 days is read once per hour and one of 8 days never", async () => {
  const w = await setup("pending");
  let total = 0;
  for (let m = 2 * 24 * 60; m < 2 * 24 * 60 + 180; m += 10) {
    w.to(m * MIN);
    total += await w.pass();
  }
  expect(total).toBe(3);
  w.to(8 * DAY);
  expect(await w.pass()).toBe(0);
});

test("the last-read record survives a new store", async () => {
  const w = await setup("pending");
  w.to(30 * MIN);
  expect(await w.pass()).toBe(1);
  w.reopen();
  w.to(35 * MIN);
  expect(await w.pass()).toBe(0);
});

test("a pass reads at most 20 commits, newest first", async () => {
  const w = await setup("pending", 50);
  expect(await w.pass()).toBe(20);
  expect(w.reads[0]).toBe(sha(50));
  expect(await w.pass()).toBe(20);
  expect(await w.pass()).toBe(10);
});

test("a commit pushed twice is read once per pass", async () => {
  const w = await setup("success");
  w.store().appendEvent("ship.pushed", { card: "A-1", commit: sha(1), branch: "m", repo: REPO });
  expect(await w.pass()).toBe(1);
});

test("a new push is read in the next pass, ahead of a backlog read earlier", async () => {
  const w = await setup("pending", 30);
  await w.pass();
  w.store().appendEvent("ship.pushed", { card: "A-99", commit: sha(99), branch: "m", repo: REPO });
  await w.pass();
  expect(w.reads[0]).toBe(sha(99));
  expect(w.reads).toHaveLength(11);
});
