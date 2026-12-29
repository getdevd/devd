import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { CheckResult } from "../../../src/vcs/code-host.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REPO = "/srv/example";
const MIN = 60_000;
const HOUR = 60 * MIN;
const sha = (n: number) => n.toString(16).padStart(40, "0");

async function setup(olderReads: (number | null)[]) {
  const mod = await import("../../../src/ship/ci-failure.ts").catch(() => null);
  expect(mod?.watchPushed).toBeDefined();
  if (mod === null) throw new Error("the ci-failure module is missing");
  const clock = new FakeClock(10 * 24 * HOUR);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // Older commits, pushed 2 hours ago, each with a stored read made 90 minutes ago.
  const pushedAt = clock.now() - 2 * HOUR;
  olderReads.forEach((checks, i) => {
    store.appendEvent("ship.pushed", { card: `O-${i}`, commit: sha(i), branch: "m", repo: REPO });
    store.recordCiRead(REPO, sha(i), pushedAt + 30 * MIN, false, checks);
  });
  clock.advance(2 * HOUR);
  const reads: string[] = [];
  let answer: (commit: string) => readonly CheckResult[] = () => [];
  const pass = async () => {
    // Two projects of the repo run the rule in the same pass.
    for (let p = 0; p < 2; p++)
      await mod.watchPushed(store, {
        repos: [REPO],
        now: clock.now(),
        read: async (_repo, commit) => {
          reads.push(commit);
          return answer(commit);
        },
        onError: (_, cause) => {
          throw cause;
        },
      });
  };
  const push = (n: number) =>
    store.appendEvent("ship.pushed", {
      card: `N-${n}`,
      commit: sha(100 + n),
      branch: "m",
      repo: REPO,
    });
  return { clock, store, reads, pass, push, answer: (f: typeof answer) => (answer = f) };
}

test("a quiet repo reads only its newest commit, once an hour", async () => {
  const { clock, reads, pass, push } = await setup([0, 0, 0, 0, 0]);
  for (const n of [1, 2, 3]) push(n);
  for (let i = 0; i < 10; i++) {
    await pass();
    clock.advance(MIN);
  }
  expect(reads).toEqual([sha(103)]);
  clock.advance(HOUR);
  await pass();
  expect(reads).toEqual([sha(103), sha(103)]);
});

test("a repo with 4 reads of 0 checks is not quiet: each new commit is read at once", async () => {
  const { reads, pass, push } = await setup([0, 0, 0, 0]);
  for (const n of [1, 2, 3]) push(n);
  await pass();
  for (const n of [1, 2, 3]) expect(reads).toContain(sha(100 + n));
});

test("a repo with 5 failed reads is not quiet: a new commit returns to the first-pass read", async () => {
  const { reads, pass, push } = await setup([null, null, null, null, null]);
  push(1);
  await pass();
  expect(reads).toContain(sha(101));
});

test("a quiet repo returns to the normal rules when the hourly read finds a failed check", async () => {
  const { clock, store, reads, pass, push, answer } = await setup([0, 0, 0, 0, 0]);
  for (const n of [1, 2, 3]) push(n);
  answer((commit) =>
    commit === sha(103)
      ? [{ source: "check-run", id: 7, name: "ci", state: "failure", sha: commit }]
      : [],
  );
  await pass();
  expect(reads[0]).toBe(sha(103));
  expect(store.pendingMessages(["eng:N-3"]).length).toBe(1);
  clock.advance(MIN);
  await pass();
  expect(reads).toContain(sha(101));
  expect(reads).toContain(sha(102));
});

test("a recent read that found a check on an older commit makes the repo a normal one", async () => {
  const { clock, store, reads, pass, push } = await setup([0, 0, 0, 0, 0, 0]);
  store.recordCiRead(REPO, sha(0), clock.now() - 5 * MIN, false, 2);
  push(1);
  await pass();
  expect(reads).toContain(sha(101));
});

test("a quiet repo keeps reading its newest commit hourly after an empty read is final", async () => {
  const { clock, store, reads, pass } = await setup([0, 0, 0, 0, 0]);
  store.recordCiRead(REPO, sha(4), clock.now() - 2 * HOUR, true, 0);
  await pass();
  expect(reads).toEqual([sha(4)]);
});
