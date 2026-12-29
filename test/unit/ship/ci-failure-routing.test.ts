import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { CheckResult } from "../../../src/vcs/code-host.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "/srv/example";
const ONE = "a".repeat(40);
const TWO = "b".repeat(40);

async function load() {
  const mod = await import("../../../src/ship/ci-failure.ts").catch(() => null);
  expect(mod?.routeFailedCi).toBeDefined();
  if (mod === null) throw new Error("the ci-failure module is missing");
  return mod;
}

/** A running Engineer session of the card. */
function live(store: Store, card: string): string {
  const id = crypto.randomUUID();
  store.insertSession({
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: `devd-${card}`,
    cwd: `/w/${card}`,
    status: "running",
    started_at: 1_000,
  });
  return id;
}

function open() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // Two cards pushed, one commit each.
  store.appendEvent("ship.pushed", { card: "A-1", commit: ONE, branch: "main", repo: REPO });
  store.appendEvent("ship.pushed", { card: "A-2", commit: TWO, branch: "main", repo: REPO });
  for (const card of ["A-1", "A-2"]) live(store, card);
  return { clock, store };
}

const failed = (sha: string, name = "build"): CheckResult => ({
  source: "check-run",
  id: 7,
  name,
  state: "failure",
  sha,
});

test("a failed CI result reaches the card that pushed the commit, and no other", async () => {
  const { routeFailedCi } = await load();
  const { store } = open();
  const pushed = { commit: ONE, card: "A-1" };
  expect(routeFailedCi(store, pushed, [failed(ONE)])).toBe(1);
  const mine = store.pendingMessages(["eng:A-1"]);
  expect(mine).toHaveLength(1);
  expect(mine[0]?.text).toContain(ONE);
  expect(store.pendingMessages(["eng:A-2"])).toEqual([]);
  // The same result is not sent twice.
  expect(routeFailedCi(store, pushed, [failed(ONE)])).toBe(0);
  expect(store.pendingMessages(["eng:A-1"])).toHaveLength(1);
});

function watcher(
  clock: FakeClock,
  store: Store,
  results: (commit: string) => readonly CheckResult[],
  repos = [REPO],
) {
  const asked: string[] = [];
  return {
    asked,
    run: async () => {
      const { watchPushed } = await load();
      await watchPushed(store, {
        repos,
        now: clock.now(),
        read: async (repo, commit) => {
          asked.push(`${repo} ${commit}`);
          return results(commit);
        },
        onError: (_, cause) => {
          throw cause;
        },
      });
    },
  };
}

const run = (state: CheckResult["state"], sha: string, id = 1): CheckResult => ({
  source: "check-run",
  id,
  name: "ci",
  state,
  sha,
});

test("the watch routes the failure of a pushed commit and reads only the commit still pending on the next pass", async () => {
  const { clock, store } = open();
  const w = watcher(clock, store, (c) => (c === TWO ? [failed(TWO)] : [run("pending", ONE)]));
  await w.run();
  expect(store.pendingMessages(["eng:A-2"]).map((m) => m.text)).toEqual([
    expect.stringContaining(TWO),
  ]);
  expect(store.pendingMessages(["eng:A-1"])).toEqual([]);
  // The failed commit is final and not read again; the pending one is. The failure is sent once.
  w.asked.length = 0;
  await w.run();
  expect(w.asked).toEqual([`${REPO} ${ONE}`]);
  expect(store.pendingMessages(["eng:A-2"])).toHaveLength(1);
});

test("a check that fails hours after a green one, and after the Engineer exited, is queued for its card", async () => {
  const { clock, store } = open();
  for (const s of store.liveSessions()) store.recordSessionExit(s.session_id, null);
  const first = run("pending", ONE, 1);
  let results: CheckResult[] = [first];
  const w = watcher(clock, store, (c) => (c === ONE ? results : []));
  await w.run();
  expect(store.pendingMessages(["eng:A-1"])).toEqual([]);
  // Three hours on, GitHub registers another check and it fails.
  clock.advance(3 * 3_600_000);
  results = [first, { ...run("failure", ONE, 2), name: "e2e" }];
  await w.run();
  expect(store.pendingMessages(["eng:A-1"]).map((m) => m.text)).toEqual([
    expect.stringContaining(ONE),
  ]);
});

test("a commit of a repo named in the project is watched, and one of another repo is not", async () => {
  const { clock, store } = open();
  const OTHER = "/srv/other";
  const other = "c".repeat(40);
  store.appendEvent("ship.pushed", { card: "A-3", commit: other, branch: "main", repo: OTHER });
  store.appendEvent("ship.pushed", { card: "A-4", commit: "d".repeat(40), repo: "/srv/else" });
  const w = watcher(clock, store, (c) => [failed(c)], [REPO, OTHER]);
  await w.run();
  expect(w.asked.sort()).toEqual([`${REPO} ${ONE}`, `${REPO} ${TWO}`, `${OTHER} ${other}`].sort());
  expect(store.pendingMessages(["eng:A-3"])).toHaveLength(1);
  expect(store.pendingMessages(["eng:A-4"])).toEqual([]);
});
