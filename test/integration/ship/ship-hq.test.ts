/**
 * `devd ship` on a worker: the review verdicts are HQ's. The command runs through the real
 * entry point with the fake HQ as its transport; the worker's own store is seeded to
 * disagree with HQ. A slow HQ shows that every ledger answer is awaited before it is used.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, EXIT_FAIL, EXIT_OK } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { HQ_SSH, HqWorld, SESSION_ENV } from "../../helpers/hq-world.ts";
import { fileRecorder, keyLookups } from "../../helpers/key-recorder.ts";
import { pollUntil, turn } from "../../helpers/race.ts";
import { ShipRepo, storeReview, storeVerify } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The worst test: about 12 git children of the test itself (commits, keys, a teammate's
// push) and of one or two ship calls. No call waits on real time.
setDefaultTimeout(budget({ git: 20 }));

/** How long a command that must stay held is watched, in ms. */
const WAIT_MS = 1_500;
/** How long the command may take to reach the held delivery, in ms. */
const REACH_MS = 20_000;

const own = () => lastingTempDir("devd-ship-hq-", () => {});
const CARD = "A-1";
const CANARY = `CANARY-${crypto.randomUUID()}`;

const WORKER_CONFIG = {
  hq: HQ_SSH,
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

const STATES = [
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-todo", name: "Todo" },
];

async function setup() {
  const repo = await ShipRepo.create({}, own());
  repo.config({ ship_mode: "direct" });
  await repo.commit({ "src/greet.ts": "export const greet = 1;\n" }, "Add the greeting");
  const clock = new SupervisedClock(10_000);
  const world = new HqWorld(clock, undefined, CARD);
  // The worker's devd home: a config with `hq`, and its own store.
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(
    join(repo.home, ".devd", "config.json"),
    JSON.stringify(inClone(WORKER_CONFIG, repo.dir)),
  );
  const opened = Store.open(join(repo.home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // A worker holds no tracker key; it reads the card text its session saved.
  store.saveCardText({
    card_id: LinearId.parse(CARD),
    connection: "one",
    title: "Greet the user",
    description: "Say hello.",
    saved_at: 1,
  });
  const tracker = new FakeTracker(STATES);
  tracker.put(CARD, "In Progress", "Greet the user", "Say hello.");
  const { factory } = fakeFactory({ one: tracker });
  const host = new FakeCodeHost(repo.remote, clock);

  /** `devd ship A-1` as the Engineer's session on the worker runs it. */
  async function ship(wrap = (env: Record<string, string>) => env) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: wrap({ ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one", ...SESSION_ENV }),
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("these tests never review");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => host,
      readStdin: async () => "",
      transport: world,
    };
    const code = await main(["ship", CARD, "--project", "p1"], deps);
    return { code, out, err: errText };
  }
  /** The worker's own verify result, and the verdicts on HQ and on the worker. */
  async function seed(hq: "PASS" | "FAIL", local: "PASS" | "FAIL" | null) {
    const key = await repo.key();
    storeVerify(store, CARD, key, true);
    if (local !== null) storeReview(store, CARD, key, local);
    world.store((s) =>
      s.recordReviewVerdict({
        card_id: CARD,
        base_commit: key.base,
        head_tree: key.tree,
        round: 1,
        verdict: hq,
        findings: "[]",
      }),
    );
    return key;
  }
  /** Every reply of HQ comes one event-loop turn late. */
  function slowHq() {
    const real = world.exec.bind(world);
    world.exec = async (machine, argv, opts) => {
      await turn();
      await turn();
      return real(machine, argv, opts);
    };
  }
  const events = (kind: string) => ({
    hq: world.store((s) => s.eventsOfKind(kind)),
    worker: store.eventsOfKind(kind),
  });
  const calls = (op: string) => world.calls.filter((c) => c.argv.includes(op));
  return { repo, world, store, host, tracker, ship, seed, slowHq, calls, events };
}

/** The command refused with `code` and printed it. */
function expectRefused(res: { code: number; out: string }, code: string) {
  expect(res.code).toBe(EXIT_FAIL);
  expect(res.out).toStartWith(`refused ${code}`);
}

describe("devd ship on a worker reads the verdict from HQ", () => {
  test("the change lands with no tracker key read from env or the poll env file", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    const pollEnv = join(t.repo.home, ".devd", "poll.env");
    writeFileSync(pollEnv, `DEVD_TEST_KEY_ONE=${CANARY}\n`);
    const env = keyLookups("DEVD_TEST_KEY_ONE");
    const files = fileRecorder([pollEnv]);
    try {
      expect(await t.ship(env.wrap)).toMatchObject({ code: EXIT_OK, out: "merged\n" });
      expect(files.seen()).toEqual([]);
    } finally {
      files.restore();
    }
    expect(env.lookups()).toBe(0);
    expect(JSON.stringify(t.world.calls)).not.toContain(CANARY);
  });

  test("HQ holds a PASS and the worker a FAIL: the change lands", async () => {
    const t = await setup();
    await t.seed("PASS", "FAIL");
    const before = await t.repo.remoteRef("refs/heads/main");
    expect(await t.ship()).toMatchObject({ code: EXIT_OK, out: "merged\n" });
    expect(await t.repo.remoteRef("refs/heads/main")).not.toBe(before);
    expect(t.calls("reviewPassed")).toHaveLength(1);
  });

  test("HQ holds a FAIL and the worker a PASS: refused as no-review-pass, nothing pushed", async () => {
    const t = await setup();
    await t.seed("FAIL", "PASS");
    const before = await t.repo.remoteRef("refs/heads/main");
    expectRefused(await t.ship(), "no-review-pass");
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
  });

  test("a slow HQ answering false still refuses: the answer is awaited, not tested as a promise", async () => {
    const t = await setup();
    await t.seed("FAIL", "PASS");
    t.slowHq();
    const before = await t.repo.remoteRef("refs/heads/main");
    expectRefused(await t.ship(), "no-review-pass");
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
    expect(t.host.calls).toHaveLength(0);
  });

  test("a slow HQ answering true lands the change", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    t.slowHq();
    expect(await t.ship()).toMatchObject({ code: EXIT_OK, out: "merged\n" });
  });
});

describe("a rebase is recorded on HQ", () => {
  test("markRebased and carryReview land on HQ, not on the worker", async () => {
    const t = await setup();
    const old = await t.seed("PASS", null);
    await t.repo.moveMain();
    expect(await t.ship()).toMatchObject({ code: EXIT_OK, out: "rebased\n" });
    const key = await t.repo.key();
    expect(key.tree).not.toBe(old.tree);
    expect(t.world.store((s) => s.reviewBudget(CARD).rebased_at)).not.toBeNull();
    expect(t.world.store((s) => s.latestReviewVerdict(CARD, key.base, key.tree))).toMatchObject({
      verdict: "PASS",
      carried_from_tree: old.tree,
    });
    // The worker's own store holds no budget and no verdict.
    expect(t.store.reviewBudget(CARD).rebased_at).toBeNull();
    expect(t.store.latestReviewVerdictForCard(CARD)).toBeNull();
  });

  test("a markRebased that may have run: the error names it, no push, no retry of the write", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    const moved = await t.repo.moveMain();
    t.world.failIf = (call) =>
      call.argv.includes("markRebased") ? { kind: "unreachable", detail: "no route" } : null;
    const res = await t.ship();
    expectRefused(res, "hq-failed");
    expect(res.out).toContain("may have run");
    expect(t.calls("markRebased")).toHaveLength(1);
    expect(t.host.calls).toHaveLength(0);
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(moved);
    expect(await t.repo.remoteRef("refs/heads/devd/A-1")).toBe("");
  });

  test("a carryReview whose reply was lost: the error names it, no push, no retry of the write", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    const moved = await t.repo.moveMain();
    t.world.loseReplyIf = (call) =>
      call.argv.includes("carryReview") ? { kind: "unreachable", detail: "lost" } : null;
    const res = await t.ship();
    expectRefused(res, "hq-failed");
    expect(res.out).toContain("may have run");
    expect(t.calls("carryReview")).toHaveLength(1);
    expect(t.host.calls).toHaveLength(0);
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(moved);
  });

  test("HQ down at the review check: HQ down, retry, nothing pushed", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    const before = await t.repo.remoteRef("refs/heads/main");
    t.world.failIf = (call) =>
      call.argv.includes("reviewPassed") ? { kind: "unreachable", detail: "no route" } : null;
    const res = await t.ship();
    expectRefused(res, "hq-failed");
    expect(res.out).toContain("HQ down, retry");
    expect(t.calls("reviewPassed")).toHaveLength(4);
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
  });
});

describe("devd ship logs its events on HQ", () => {
  test("card.landed and ship.call are on HQ and not on the worker", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    expect(await t.ship()).toMatchObject({ code: EXIT_OK, out: "merged\n" });
    const landed = t.events("card.landed");
    expect(landed.hq.map((e) => e.data)).toMatchObject([{ card: CARD }]);
    expect(landed.worker).toEqual([]);
    const call = t.events("ship.call");
    expect(call.hq.map((e) => e.data)).toMatchObject([{ card: CARD, outcome: "merged" }]);
    expect(call.worker).toEqual([]);
  });

  test("a delayed landing record on HQ holds the command: it does not go on to the tracker move", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    const real = t.world.exec.bind(t.world);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let landedReached = false;
    let trackerReached = false;
    const realSetState = t.tracker.setState.bind(t.tracker);
    t.tracker.setState = (id, stateId) => {
      trackerReached = true;
      release();
      return realSetState(id, stateId);
    };
    t.world.exec = async (m, argv, opts) => {
      // The landing and its card.landed are one call on HQ.
      if (argv.some((a) => a.includes("finishLanding"))) {
        landedReached = true;
        await gate;
      }
      return real(m, argv, opts);
    };
    let finished = false;
    const running = t.ship().then((r) => {
      finished = true;
      return r;
    });
    let result: Awaited<typeof running> | undefined;
    try {
      expect(await pollUntil(() => landedReached || finished, REACH_MS)).toBe(true);
      expect(landedReached).toBe(true);
      // Without the await the command would go on to the tracker move within this wait.
      expect(await pollUntil(() => trackerReached || finished, WAIT_MS)).toBe(false);
      expect(t.events("card.landed").hq).toEqual([]);
    } finally {
      release();
      result = await running;
    }
    expect(result.code).toBe(EXIT_OK);
    expect(t.events("card.landed").hq).toHaveLength(1);
    expect(t.events("ship.call").hq).toHaveLength(1);
  });

  test("a rejected append warns and keeps the exit code", async () => {
    const t = await setup();
    await t.seed("PASS", null);
    t.world.failIf = (c) =>
      c.argv.includes("appendEvent") ? { kind: "unreachable", detail: "no route" } : null;
    const res = await t.ship();
    expect(res).toMatchObject({ code: EXIT_OK, out: "merged\n" });
    expect(res.err).toContain("could not record ship.call on HQ");
    expect(t.events("ship.call")).toEqual({ hq: [], worker: [] });
  });
});
