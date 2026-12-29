import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { listCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const oid = (n: number) => n.toString(16).padStart(2, "0").repeat(20);
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Backlog", in_progress: "Backlog", in_review: "Backlog", done: "Done" },
} satisfies Connection;
const USAGE = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };

async function rig(o: { verdict?: boolean } = {}) {
  const mod = await import("../../../src/tick/rules.ts");
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      release: { mode: "auto", staging_command: ["deploy"], after_commits: 3 },
    }),
  );
  const history = [1, 2];
  const idx = (c: string) => history.findIndex((n) => oid(n) === c);
  for (const n of history)
    store.putVerification(
      {
        card_id: CardId.parse(`C-${n}`),
        base_commit: oid(0),
        tree_id: oid(n + 100),
        passed: true,
        verified_at: 1,
        result: {},
      },
      "full",
    );
  store.appendDeployResultOnce({ project: "p", commit: oid(1), attempt: 1, exit: 0, output: "o" });
  store.saveCardText({
    card_id: LinearId.parse("C-20"),
    connection: "c",
    title: "t",
    description:
      "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: it works\n",
    saved_at: 1,
  });
  store.finishLanding({
    card_id: CardId.parse("C-20"),
    commit: oid(2),
    repo,
    merge_time: 50,
    card_class: "1-3",
    connection: "c",
  });
  if (o.verdict === true)
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("C-20"),
        commit_sha: oid(2),
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      USAGE,
    );
  else
    store.appendEvent("verify.waits", {
      card: "C-20",
      commit: oid(2),
      surface: null,
      why: "w",
      reason: "not-in-tag",
    });
  writeFileSync(join(dir, "linear.key"), "key\n");
  const { factory } = fakeFactory({ c: new FakeTracker([]) });
  const config: Config = {
    linear: { key_file: join(dir, "linear.key") },
    connections: { c: CONN },
    projects: { p: { repo, connection: "c" } },
  };
  const calls = new TickCalls(clock);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const started: string[][] = [];
  const ctx: TickCtx = {
    config,
    env: { K: "k", HOME: dir },
    tracker: calls.tracker(factory),
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: {
      store,
      clock,
      runner: Object.assign(new StubRunner(), {
        detach: async (argv: readonly string[]) => {
          started.push([...argv]);
          return ok(undefined);
        },
      }),
      lockDir: dir,
      rolesDir: dir,
    },
    version: "0",
    seams: calls.seams({
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
      clone: async () => null,
      head: async () => ({ commit: oid(2), tree: oid(102) }),
      commitsAfter: async (_r, head, since) => idx(head) - (since === null ? -1 : idx(since)),
      descends: async (_r, commit, deployed) => idx(commit) >= 0 && idx(commit) <= idx(deployed),
    }),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    calls,
  };
  const maintain = async () => {
    const carry = { flags: [], rows: [], listOnce: listCards, forgetList: () => {} };
    // The release step runs first in a pass, then the own-share steps, then the shared maintenance.
    await mod.produceRelease("p", ctx, carry.flags);
    await mod.produceOwnShares("p", ctx, carry);
    await mod.produceMaintenance("p", ctx, carry);
  };
  const skips = () => store.eventsOfKind("tick.step-skipped").map((e) => e.data);
  const endBudget = () => {
    calls.holdBack(60_000);
    clock.advance(46_000);
    expect(calls.ended()).toBe(true);
    expect(calls.expired()).toBe(false);
  };
  const expire = () => {
    clock.advance(10 * 60_000);
    expect(calls.expired()).toBe(true);
  };
  const events = (kind: string) => store.eventsOfKind(kind);
  return { ctx, maintain, skips, endBudget, expire, events, started };
}

describe("the staging deploy step has its own share of the pass", () => {
  test("with the budget ended, a card that waits on a deploy makes one card-waits launch", async () => {
    const w = await rig();
    w.endBudget();
    await w.maintain();
    const launches = w.events("deploy.launch");
    expect(launches).toHaveLength(1);
    expect(launches[0]?.data).toMatchObject({ reason: "card-waits", cards: ["C-20"] });
    expect(w.skips().filter((d) => d.step === "runStagingDeploys")).toEqual([]);
    expect(w.events("tick.error")).toEqual([]);
  });

  test("with the pass expired, the step writes no launch and no not-due", async () => {
    const w = await rig();
    w.expire();
    await w.maintain();
    expect(w.events("deploy.launch")).toEqual([]);
    expect(w.events("deploy.not-due")).toEqual([]);
  });

  test("with the budget ended and a PASS verdict, one not-due lists the card with reason verdict", async () => {
    const w = await rig({ verdict: true });
    w.endBudget();
    await w.maintain();
    expect(w.events("deploy.launch")).toEqual([]);
    const notDue = w.events("deploy.not-due");
    expect(notDue).toHaveLength(1);
    expect(notDue[0]?.data).toMatchObject({
      count: 1,
      threshold: 3,
      cards: [{ card: "C-20", reason: "verdict" }],
    });
  });

  test("a step without its own share still writes one skip", async () => {
    const w = await rig();
    w.endBudget();
    await w.maintain();
    expect(w.skips().filter((d) => d.step === "wakeReadyLow")).toEqual([
      { project: "p", step: "wakeReadyLow", reason: "budget-ended" },
    ]);
  });
});
