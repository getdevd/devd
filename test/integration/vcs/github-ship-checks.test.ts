/**
 * `shipCard` in `pr` mode over the GitHub host and a stub `gh`: which commit a check result
 * belongs to, what an unreadable check read does, and which rerun counts.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { type ShipOutcome, shipCard } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { githubHost } from "../../../src/vcs/github.ts";
import { budget } from "../../helpers/budget.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { CARD_BRANCH, ShipRepo, storeReview, storeVerify } from "../../helpers/ship-repo.ts";
import { STUB_GH } from "../../helpers/stub-gh.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-todo", name: "Todo" },
];

const CONFIG: Config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};

const A = "a".repeat(40);

/** The stub answers at once; each gh call gets this long. */
const GH_MS = 1_000;

// The worst test makes three ship calls (open, then two reads) of at most five gh calls
// each, 15 in a row, so 15 x GH_MS = 15 s of deadlines, plus 14 git children of the test
// itself (the repo setup, commits and keys). budget_s: 15 s of gh deadlines, the setup and
// 10 s of clean-up fit in 25 s.
setDefaultTimeout(budget({ git: 14, calls: 15, callMs: GH_MS }));

async function setup() {
  const r = await ShipRepo.create(
    {},
    lastingTempDir("devd-ship-checks-", () => {}),
  );
  r.config({ ship_mode: "pr", ship_checks: ["ci"] });
  await r.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  const clock = new SupervisedClock(10_000);
  const opened = Store.open(join(r.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const open = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!open.ok) throw new Error(open.error.kind);

  const stubDir = join(r.home, "stub");
  const bin = join(stubDir, "bin");
  await Bun.write(join(bin, "gh"), STUB_GH);
  chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(stubDir, "calls"), "");
  const logger = new MemoryLogger(clock);
  const host = githubHost({
    clock,
    logger,
    env: childEnv(r.home, { PATH: withPath(bin), STUB_DIR: stubDir, REMOTE: r.remote }),
    cwd: r.dir,
    timeoutMs: () => GH_MS,
  });
  const deadline = new FakeClock(0);
  const deps = {
    store,
    clock,
    logger,
    git: gitRunner({ clock, logger, env: r.env() }),
    host: () => host,
    tracker: open.value,
    lockDir: join(r.home, "locks"),
    deadlineMs: 4_000,
    startDeadline: (ms: number) => clockDeadline(deadline, ms),
  };
  const ship = (): Promise<ShipOutcome> =>
    shipCard({ card: LinearId.parse("A-1"), cwd: r.dir, repo: "example-handle2/one" }, deps);
  const put = (name: string, text: string) => writeFileSync(join(stubDir, name), text);
  const drop = (name: string) => rmSync(join(stubDir, name));
  return {
    ship,
    put,
    drop,
    calls: () => readFileSync(join(stubDir, "calls"), "utf8").trim().split("\n"),
    merges: () =>
      readFileSync(join(stubDir, "calls"), "utf8")
        .split("\n")
        .filter((c) => c.startsWith("pr merge")),
    /** Ships once to push and open the PR, with a passing verify and review, and returns the PR head. */
    async open(): Promise<string> {
      const key = await r.key();
      storeVerify(store, "A-1", key, true);
      storeReview(store, "A-1", key, "PASS");
      await ship();
      return r.remoteRef(`refs/heads/${CARD_BRANCH}`);
    },
  };
}

const run = (id: number, status: string, conclusion: string | null, name = "ci") => ({
  id,
  name,
  status,
  conclusion,
});
const runs = (...items: ReturnType<typeof run>[]) =>
  JSON.stringify([{ total_count: items.length, check_runs: items }]);
const statuses = (...items: { id: number; context: string; state: string }[]) =>
  JSON.stringify([{ total_count: items.length, statuses: items }]);

describe("devd ship: check results by commit", () => {
  test("a success on another commit does not count; one on the head does", async () => {
    const t = await setup();
    const head = await t.open();
    t.put(`runs-${A}.out`, runs(run(1, "completed", "success")));
    expect(await t.ship()).toEqual({ kind: "ci-pending", waiting: ["ci"] });
    const reads = t.calls().filter((c) => c.includes("/commits/"));
    expect(reads.length).toBeGreaterThan(0);
    for (const c of reads) expect(c).toContain(`/commits/${head}/`);
    expect(t.merges()).toEqual([]);

    t.put(`runs-${head}.out`, runs(run(2, "completed", "success")));
    expect((await t.ship()).kind).toBe("merged");
    expect(t.merges()).toHaveLength(1);
  });

  test("an unreadable check read waits as checks-unreadable and merges nothing", async () => {
    const t = await setup();
    const head = await t.open();
    t.put(`runs-${head}.out`, runs(run(1, "completed", "success")));
    t.put(`runs-${head}.exit`, "1");
    expect(await t.ship()).toEqual({ kind: "ci-pending", waiting: ["checks-unreadable"] });
    t.drop(`runs-${head}.exit`);
    t.put(`status-${head}.out`, "this is not json");
    expect(await t.ship()).toEqual({ kind: "ci-pending", waiting: ["checks-unreadable"] });
    expect(t.merges()).toEqual([]);
  });

  test("a ci that succeeded as a check run and failed as a status does not merge", async () => {
    const t = await setup();
    const head = await t.open();
    t.put(`runs-${head}.out`, runs(run(1, "completed", "success")));
    t.put(`status-${head}.out`, statuses({ id: 5, context: "ci", state: "failure" }));
    const res = await t.ship();
    expect(res.kind).toBe("refused");
    expect(t.merges()).toEqual([]);
  });

  const olders: { name: string; older: ReturnType<typeof run> }[] = [
    { name: "a pending", older: run(1, "in_progress", null) },
    { name: "a failed", older: run(1, "completed", "failure") },
  ];
  for (const { name, older } of olders) {
    for (const olderFirst of [true, false]) {
      test(`${name} older ci run, listed ${olderFirst ? "first" : "last"}, loses to a newer success`, async () => {
        const t = await setup();
        const head = await t.open();
        const newer = run(2, "completed", "success");
        t.put(`runs-${head}.out`, runs(...(olderFirst ? [older, newer] : [newer, older])));
        expect((await t.ship()).kind).toBe("merged");
        expect(t.merges()).toHaveLength(1);
      });
    }
  }
});
