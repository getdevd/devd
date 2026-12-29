/**
 * `shipCard` with test doubles for git and the code host: stalls, a lost push answer,
 * a remote that moves under the push, and two cards of one repo shipping at once.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  SHIP_DEADLINE_MS,
  type ShipCode,
  type ShipOutcome,
  shipCard,
} from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import { type GitRunner, gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeCodeHost, type HostCall } from "../../helpers/fake-code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { frozenClock, pollUntil, realClock, turn, withDeadline } from "../../helpers/race.ts";
import { CARD_BRANCH, ShipRepo, storeReview, storeVerify } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

/** How long a cut call may take to answer once its clock passed the limit: a bound on a failure only. */
const ANSWER_MS = 10_000;

/** The deadline of every ship call here, in the milliseconds of a fake clock the test moves. */
const STALL_DEADLINE_MS = 4_000;

// The worst test: 14 git children of the test itself (worktree, commits, keys, moves of main).
// No call waits on real time: a deadline passes only when the test moves its clock.
setDefaultTimeout(budget({ git: 14 }));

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

const HOST_OPS: readonly HostCall["op"][] = ["findPr", "openPr", "checksAt", "merge"];

const OUTCOMES = ["rebased", "pr-open", "ci-pending", "merged", "refused"];

type Setup = Awaited<ReturnType<typeof setup>>;

// The tests outside the deadline scenarios run at once, and the end of one test removes the
// plain temp dirs of all of them: each repo is kept until the file ends.
const own = () => lastingTempDir("devd-ship-api-", () => {});

async function setup(repoConfig: Record<string, unknown> = {}, repo?: ShipRepo) {
  const r = repo ?? (await ShipRepo.create({}, own()));
  if (repo === undefined) {
    r.config(repoConfig);
    await r.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  }
  const clock = new SupervisedClock(10_000);
  // The call's deadline runs on its own fake clock: it passes only when a test moves it.
  const deadline = new FakeClock(0);
  const opened = Store.open(join(r.home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker(STATES);
  for (const id of ["A-1", "A-2"]) tracker.put(id, "In Progress", "Greet the user", "Say hello.");
  const env = { DEVD_TEST_KEY_ONE: "sentinel-value-one" };
  const open = openConnection(CONFIG, "p1", env, fakeFactory({ one: tracker }).factory);
  if (!open.ok) throw new Error(open.error.kind);
  const host = new FakeCodeHost(r.remote, clock);
  const logger = new MemoryLogger(clock);
  const realGit = gitRunner({ clock, logger, env: r.env() });
  const deps = {
    store,
    clock,
    logger,
    git: realGit,
    host: () => host,
    tracker: open.value,
    lockDir: join(r.home, "locks"),
    deadlineMs: STALL_DEADLINE_MS,
    startDeadline: (ms: number) => clockDeadline(deadline, ms),
  };
  const ship = async (git: GitRunner = realGit, card = "A-1", cwd = r.dir) =>
    shipCard({ card: LinearId.parse(card), cwd, repo: "example-handle2/one" }, { ...deps, git });
  async function pass(card = "A-1", dir = r.dir) {
    const key = await r.key(dir);
    storeVerify(store, card, key, true);
    storeReview(store, card, key, "PASS");
  }
  return { repo: r, clock, deadline, store, host, realGit, ship, pass, deps };
}

/** The outcome is a refusal whose code is `code`, with a non-empty valid and next. */
function expectRefusal(outcome: ShipOutcome, code: ShipCode) {
  expect(outcome.kind).toBe("refused");
  if (outcome.kind !== "refused") return;
  expect(outcome.reason).toStartWith(code);
  expect(outcome.refusal.code).toBe(code);
  expect(outcome.refusal.valid).not.toBe("");
  expect(outcome.refusal.next).not.toBe("");
}

/**
 * A git runner that does not answer `op` until the call's deadline clock reaches its limit,
 * and calls `reached` when that call arrives. Then it answers with an error, as the real
 * runner does when it cuts a command at the limit. ship waits for that answer for up to 3 s
 * of real time, so a runner that never answers would add the whole wait to each stall.
 */
const stallOn =
  (t: Setup, op: string, reached: () => void): GitRunner =>
  (req) => {
    if (req.args[0] !== op) return t.realGit(req);
    reached();
    return new Promise((resolve) => {
      t.deadline.timer(STALL_DEADLINE_MS, () => resolve(err("cut at the limit")));
    });
  };

/**
 * Runs one call that stalls: waits until the stalled operation is reached (the call is
 * really blocked in it), then moves the call's deadline clock to its limit. The outcome
 * is what is asserted. A call that ends before it reaches the stall ends the wait too.
 */
async function cutAtDeadline(
  t: Setup,
  reached: Promise<void>,
  call: () => Promise<ShipOutcome>,
): Promise<{ outcome: ShipOutcome }> {
  const pending = call();
  await Promise.race([reached, pending]);
  t.deadline.advance(STALL_DEADLINE_MS);
  return { outcome: await withDeadline("a stalled ship call", pending, ANSWER_MS) };
}

/** A git stall: the runner to pass to ship, and the promise of the stall being reached. */
function gitStall(t: Setup, op: string) {
  let reach = () => {};
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return { git: stallOn(t, op, reach), reached };
}

/**
 * One deadline scenario: a fresh ShipRepo (a few quick git commands) and at most two ship
 * calls. A stalled call is cut when the test moves the call's fake clock to its limit.
 */
describe("devd ship: the call deadline", () => {
  test("a stalled git or code host operation gives refused at the deadline, and pending CI returns without it", async () => {
    const scenarios: {
      name: string;
      run: () => Promise<{ outcome: ShipOutcome }>;
    }[] = [
      {
        name: "git fetch",
        run: async () => {
          const t = await setup();
          await t.pass();
          const stall = gitStall(t, "fetch");
          return cutAtDeadline(t, stall.reached, () => t.ship(stall.git));
        },
      },
      {
        name: "git push to the default branch",
        run: async () => {
          const t = await setup({ ship_mode: "direct" });
          await t.pass();
          const stall = gitStall(t, "push");
          return cutAtDeadline(t, stall.reached, () => t.ship(stall.git));
        },
      },
      {
        name: "git commit-tree of the squash",
        run: async () => {
          const t = await setup();
          await t.repo.commit({ "b.ts": "b\n" }, "wip");
          await t.pass();
          const stall = gitStall(t, "commit-tree");
          return cutAtDeadline(t, stall.reached, () => t.ship(stall.git));
        },
      },
      ...HOST_OPS.map((op) => ({
        name: `code host ${op}`,
        run: async () => {
          const t = await setup({ ship_checks: op === "merge" ? [] : ["build"] });
          await t.pass();
          t.host.stall = op;
          return cutAtDeadline(t, t.host.whenStalled(), () => t.ship());
        },
      })),
    ];
    const pending = {
      name: "pending CI",
      run: async () => {
        const t = await setup({ ship_checks: ["build"] });
        await t.pass();
        await t.ship();
        await t.host.setCheck("build", "pending");
        // Nothing stalls and the clock does not move: the call ends by itself.
        return { outcome: await t.ship() };
      },
    };
    // At once, so the scenarios overlap.
    const runs = [...scenarios, pending].map(async (s) => ({
      name: s.name,
      ...(await s.run()),
    }));
    let results: Awaited<(typeof runs)[number]>[] = [];
    try {
      results = await Promise.all(runs);
    } finally {
      // If one scenario failed, the others still use their repositories: wait for all.
      await Promise.allSettled(runs);
    }
    for (const r of results) {
      expect(OUTCOMES).toContain(r.outcome.kind);
    }
    for (const r of results.slice(0, scenarios.length)) {
      expect({ name: r.name, outcome: r.outcome.kind }).toEqual({
        name: r.name,
        outcome: "refused",
      });
      expectRefusal(r.outcome, "timed-out");
    }
    expect(results.at(-1)?.outcome.kind).toBe("ci-pending");
  });
});

describe.concurrent("devd ship: a failing git", () => {
  test("a git command that fails is refused as git-failed, not timed-out", async () => {
    const t = await setup();
    await t.pass();
    const failing: GitRunner = (req) =>
      req.args[0] === "fetch" ? Promise.resolve(err("connection reset")) : t.realGit(req);
    const res = await t.ship(failing);
    expectRefusal(res, "git-failed");
    if (res.kind === "refused") expect(res.refusal.detail).toContain("connection reset");
  });
});

describe.concurrent("devd ship: the gate key", () => {
  test("HEAD moving between the reads of the key cannot pair one commit with another's tree", async () => {
    const t = await setup({ ship_mode: "direct" });
    const gated = await t.repo.git(["rev-parse", "HEAD"]);
    const mainBefore = await t.repo.remoteRef("refs/heads/main");
    // A sibling commit B on the same base, with its own tree. Only B holds a PASS; the
    // branch goes back to A. Both are single commits, so no squash runs.
    await t.repo.git(["reset", "-q", "--hard", mainBefore]);
    await t.repo.commit({ "late.ts": "late\n" }, "Add a late change");
    const late = await t.repo.git(["rev-parse", "HEAD"]);
    await t.pass();
    await t.repo.git(["reset", "-q", "--hard", gated]);
    let moved = false;
    const moving: GitRunner = async (req) => {
      const res = await t.realGit(req);
      if (!moved && req.args.includes("HEAD^{commit}")) {
        moved = true;
        await t.repo.git(["reset", "-q", "--hard", late]);
      }
      return res;
    };
    const res = await t.ship(moving);
    expect(moved).toBe(true);
    expect(res.kind).toBe("refused");
    expectRefusal(res, "no-verify-pass");
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(mainBefore);
  });

  test("the commit range is read from the same commit id, so the gated commit is what lands", async () => {
    const t = await setup({ ship_mode: "direct" });
    const gated = await t.repo.git(["rev-parse", "HEAD"]);
    await t.pass();
    // B, a child of A, appears once HEAD has been read.
    await t.repo.commit({ "late.ts": "late\n" }, "Add a late change");
    const late = await t.repo.git(["rev-parse", "HEAD"]);
    await t.repo.git(["reset", "-q", "--hard", gated]);
    let moved = false;
    const moving: GitRunner = async (req) => {
      const res = await t.realGit(req);
      if (!moved && req.args.includes("HEAD^{commit}")) {
        moved = true;
        await t.repo.git(["reset", "-q", "--hard", late]);
      }
      return res;
    };
    expect((await t.ship(moving)).kind).toBe("merged");
    expect(moved).toBe(true);
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(gated);
  });
});

describe.concurrent("devd ship: direct pushes", () => {
  test("the commit that passed the gate lands, even when HEAD moves before the push", async () => {
    for (const mode of ["direct", "pr"]) {
      const t = await setup({ ship_mode: mode });
      await t.pass();
      const gated = await t.repo.git(["rev-parse", "HEAD"]);
      let moved = false;
      const moving: GitRunner = async (req) => {
        if (req.args[0] === "push" && !moved) {
          moved = true;
          await t.repo.commit({ "late.ts": "late\n" }, "Add a late change");
        }
        return t.realGit(req);
      };
      expect({ mode, outcome: (await t.ship(moving)).kind }).toEqual({ mode, outcome: "merged" });
      const landedRef = mode === "direct" ? "refs/heads/main" : `refs/heads/${CARD_BRANCH}`;
      expect({ mode, landed: await t.repo.remoteRef(landedRef) }).toEqual({ mode, landed: gated });
    }
  });

  test("a push that master's move rejected is retried once after the rebase, with no new gate", async () => {
    const t = await setup({ ship_mode: "direct" });
    await t.pass();
    const fetched = await t.repo.remoteRef("refs/heads/main");
    let gates = 0;
    const reviewPassed = t.store.reviewPassed.bind(t.store);
    t.store.reviewPassed = (...args) => {
      gates++;
      return reviewPassed(...args);
    };
    const pushes: string[][] = [];
    let teammate = "";
    // The repo's pre-push hook runs on each push; it logs one line per run.
    const hookLog = join(t.repo.home, "pre-push.log");
    const hook = join(t.repo.dir, ".git", "hooks", "pre-push");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho ran >> '${hookLog}'\n`, { mode: 0o755 });
    const moving: GitRunner = async (req) => {
      if (req.args[0] === "push") {
        pushes.push([...req.args]);
        if (teammate === "") teammate = await t.repo.moveMain();
      }
      return t.realGit(req);
    };
    const res = await shipCard(
      { card: LinearId.parse("A-1"), cwd: t.repo.dir, repo: "example-handle2/one" },
      { ...t.deps, git: moving },
    );
    expect(res.kind).toBe("merged");
    expect(pushes).toHaveLength(2);
    expect(pushes[0]).toContain(`--force-with-lease=refs/heads/main:${fetched}`);
    expect(pushes[1]).toContain(`--force-with-lease=refs/heads/main:${teammate}`);
    expect(gates).toBe(1);
    expect(pushes.flat().filter((a) => a === "--no-verify")).toEqual([]);
    // The hook ran once for each push: the rejected one and the accepted one.
    expect(readFileSync(hookLog, "utf8").trim().split("\n")).toHaveLength(pushes.length);
    const landed = await t.repo.remoteRef("refs/heads/main");
    expect(await t.repo.gitIn(t.repo.remote, ["rev-parse", `${landed}^`])).toBe(teammate);
  });

  test("a push that master's move rejected, with a card file changed upstream, answers rebased and pushes no more", async () => {
    const shared = `first\n${"gap\n".repeat(10)}last\n`;
    const r = await ShipRepo.create({ "shared.ts": shared }, own());
    r.config({ ship_mode: "direct" });
    await r.commit({ "shared.ts": shared.replace("first", "card edit") }, "Edit the head");
    const t = await setup({}, r);
    await t.pass();
    const pushes: string[][] = [];
    let teammate = "";
    const moving: GitRunner = async (req) => {
      if (req.args[0] === "push") {
        pushes.push([...req.args]);
        if (teammate === "")
          teammate = await r.moveMain("shared.ts", shared.replace("last", "team edit"));
      }
      return t.realGit(req);
    };
    const res = await t.ship(moving);
    expect(res.kind).toBe("rebased");
    expect(pushes).toHaveLength(1);
    expect(await r.remoteRef("refs/heads/main")).toBe(teammate);
  });

  test("a lost answer after the push lands once: the next call reports merged and pushes nothing", async () => {
    const t = await setup({ ship_mode: "direct" });
    await t.pass();
    const before = await t.repo.remoteRef("refs/heads/main");
    let pushes = 0;
    const lossy: GitRunner = async (req) => {
      if (req.args[0] !== "push") return t.realGit(req);
      pushes++;
      await t.realGit(req);
      return err("connection reset");
    };
    expect((await t.ship(lossy)).kind).toBe("refused");
    const counting: GitRunner = (req) => {
      if (req.args[0] === "push") pushes++;
      return t.realGit(req);
    };
    expect((await t.ship(counting)).kind).toBe("merged");
    expect((await t.ship(counting)).kind).toBe("merged");
    expect(pushes).toBe(1);
    expect(
      await t.repo.gitIn(t.repo.remote, ["rev-list", "--count", `${before}..refs/heads/main`]),
    ).toBe("1");
    // A card of one repo keeps no landing row for each repo.
    expect(t.store.repoLandings("A-1")).toEqual([]);
  });
});

describe.concurrent("devd ship: one repo, two cards", () => {
  test("two concurrent ships on disjoint files both push and leave no lease", async () => {
    const t = await setup({ ship_mode: "direct" });
    const second = join(t.repo.home, "wt-a2");
    await t.repo.git([
      "worktree",
      "add",
      "-q",
      "-b",
      "devd/A-2",
      second,
      "refs/remotes/origin/main",
    ]);
    t.repo.config({ ship_mode: "direct" }, second);
    await t.repo.commit(
      { "src/other.ts": "export const other = 2;\n" },
      "Add the other module",
      second,
    );
    await t.pass("A-1", t.repo.dir);
    await t.pass("A-2", second);

    const events: string[] = [];
    // The first fetch is held at a gate until the other worker has had every chance to
    // enter: with the lock, it waits; without it, its fetch would start inside the hold.
    let holder: string | null = null;
    let atGate = () => {};
    const holderAtGate = new Promise<void>((resolve) => {
      atGate = resolve;
    });
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    // Once the test is cut (a failed handshake), no git command starts: each one ends as an
    // error at once, so a worker cannot stay in a pending git call.
    let cut = false;
    const cancelled = () => err("the test ended the call");
    // The first fetch holds the gate; it ends as cancelled when the test was cut meanwhile.
    const hold = async (who: string) => {
      holder = who;
      atGate();
      await gate;
    };
    const traced: GitRunner = async (req) => {
      const op = req.args[0];
      const who = req.cwd.startsWith(second) ? "A-2" : "A-1";
      events.push(`${who} ${op} start`);
      if (op === "fetch" && holder === null) await hold(who);
      if (cut) return cancelled();
      const res = await t.realGit(req);
      events.push(`${who} ${op} end`);
      return res;
    };
    const tracing: GitRunner = (req) => {
      if (cut) return Promise.resolve(cancelled());
      const op = req.args[0];
      if (op === "push") {
        // Neither ship pushes before both have fetched, so the second push loses the race.
        const fetched = () => events.filter((e) => e.endsWith("fetch end")).length >= 2;
        return pollUntil(fetched, ANSWER_MS).then(() => t.realGit(req));
      }
      return op === "fetch" || op === "rebase" ? traced(req) : t.realGit(req);
    };
    let settled: PromiseSettledResult<ShipOutcome>[] = [];
    // A worker that fails to take the lock sleeps on its deadline's clock before it tries
    // again. Seeing that sleep is the handshake: the worker is at the lock, waiting. The
    // clock is frozen, so no deadline can end the wait: only the holder's release does.
    const waiting: string[] = [];
    let otherSlept = () => {};
    const otherWaiting = new Promise<void>((resolve) => {
      otherSlept = resolve;
    });
    const worker = (card: string, cwd: string) =>
      shipCard(
        { card: LinearId.parse(card), cwd, repo: "example-handle2/one" },
        {
          ...t.deps,
          git: tracing,
          // The push waits for the machine gate on this clock: the first push is real work, so
          // the second must wait in real time, not on a clock that jumps at each poll.
          clock: realClock,
          startDeadline: (ms) =>
            clockDeadline(
              {
                ...frozenClock(() => {
                  waiting.push(card);
                  if (holder !== null && card !== holder) otherSlept();
                }),
                // Frozen until cleanup: then each lock wait is past its deadline.
                now: () => (cut ? 1e9 : 0),
              },
              ms,
            ),
        },
      );
    const runs = [worker("A-1", t.repo.dir), worker("A-2", second)];
    const workers = Promise.allSettled(runs);
    // A worker that ends before the handshake (a lock that holds nobody back) ends the wait.
    const ended = Promise.race(
      runs.map((r) =>
        r.then(
          () => "ended",
          () => "ended",
        ),
      ),
    );
    try {
      // Both are ready: the holder sits in its fetch, and the other worker waits at the lock.
      await withDeadline(
        "both workers at the lock",
        Promise.race([Promise.all([holderAtGate, otherWaiting]), ended]),
        ANSWER_MS,
      );
      expect(waiting.some((card) => card !== holder)).toBe(true);
      expect(events.filter((e) => e.endsWith("fetch start"))).toHaveLength(1);
    } catch (err) {
      // The handshake failed: put every lock wait past its deadline, so no worker can hang.
      cut = true;
      throw err;
    } finally {
      // Whatever happened, release the gate and wait (within a bound) for both workers
      // before the repository is cleaned up.
      open();
      settled = await withDeadline("both workers end", workers, ANSWER_MS);
    }
    const [a, b] = settled.map((r) => {
      if (r.status === "rejected") throw r.reason;
      return r.value;
    });
    expect([a?.kind, b?.kind]).toEqual(["merged", "merged"]);
    // Both pushed: the remote holds the files of both cards.
    const files = await t.repo.gitIn(t.repo.remote, ["ls-tree", "-r", "--name-only", "main"]);
    expect(files.split("\n")).toEqual(expect.arrayContaining(["src/greet.ts", "src/other.ts"]));
    expect(JSON.stringify(t.store.eventsOfKind("ship.call"))).not.toContain("lease");
    expect(t.store.eventsOfKind("ship.lease")).toEqual([]);
    const first = events[0]?.split(" ")[0] ?? "";
    const other = first === "A-1" ? "A-2" : "A-1";
    const block = (who: string) => [`${who} fetch start`, `${who} fetch end`];
    // The fetch of the second ship starts after the first one's ended; the push that lost
    // the race to the first one fetches and rebases again after that.
    expect(events.slice(0, 4)).toEqual([...block(first), ...block(other)]);
  });
});

describe.concurrent("devd ship: the production deadline", () => {
  test("a host call that never answers is refused as timed-out after 90 s on the fake clock, and the outcome is stored", async () => {
    expect(SHIP_DEADLINE_MS).toBe(90_000);
    const t = await setup({ ship_checks: ["build"] });
    await t.pass();
    const clock = new FakeClock(10_000);
    t.host.stall = "findPr";
    const started = clock.now();
    const call = shipCard(
      { card: LinearId.parse("A-1"), cwd: t.repo.dir, repo: "example-handle2/one" },
      {
        ...t.deps,
        clock,
        deadlineMs: SHIP_DEADLINE_MS,
        startDeadline: (ms) => clockDeadline(clock, ms),
      },
    );
    let settled = false;
    let endedAt = -1;
    const done = call.finally(() => {
      settled = true;
      endedAt = clock.now();
    });
    try {
      // Wait until the stalled host call is reached. The ship runs real git children first, so
      // a count of event-loop turns can run out before they end on a loaded host; the bound is
      // real time, and it ends as soon as the call is reached.
      await pollUntil(() => t.host.count("findPr") > 0 || settled, 10_000);
      expect(t.host.count("findPr")).toBe(1);
      clock.advance(SHIP_DEADLINE_MS - 1);
      await turn();
      expect(settled).toBe(false);
      clock.advance(1);
      await done;
    } finally {
      // Whatever happened above, the deadline passes and the call is awaited.
      if (!settled) clock.advance(SHIP_DEADLINE_MS);
      await done.catch(() => undefined);
    }
    const outcome = await call;
    expect(outcome.kind).toBe("refused");
    expectRefusal(outcome, "timed-out");
    expect(endedAt - started).toBe(SHIP_DEADLINE_MS);
    const stored = t.store.listEvents().filter((e) => e.kind === "ship.call");
    expect(stored.at(-1)?.data).toMatchObject({
      card: "A-1",
      outcome: "refused",
      duration_ms: SHIP_DEADLINE_MS,
    });
  });
});
