import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  DEPLOY_DEFERRED_EXIT,
  type DeployCtx,
  dueDecision,
  runStagingDeploys,
} from "../../../src/tick/deploy-run.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const oid = (n: number) => n.toString(16).padStart(2, "0").repeat(20);
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "KEY",
  states: { ready: "Backlog", in_progress: "Backlog", in_review: "Backlog", done: "Done" },
};
const SHARED = ["a", "b", "c"];

function world() {
  const clock = new FakeClock(1_000);
  const home = tempDir();
  const path = join(home, "devd.db");
  const open = () => {
    const s = Store.open(path, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  const makeRepo = () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({
        lint: ["l"],
        test: ["t"],
        test_report: "r.xml",
        release: { mode: "auto", staging_command: ["deploy"], after_commits: 1 },
      }),
    );
    return repo;
  };
  const shared = makeRepo();
  const own = makeRepo();
  const config: Config = {
    connections: { c: connection },
    projects: {
      a: { repo: shared, connection: "c" },
      b: { repo: shared, connection: "c" },
      c: { repo: shared, connection: "c" },
      d: { repo: own, connection: "c" },
    },
  };
  const fake = new FakeTracker([
    { id: "s-backlog", name: "Backlog", type: "backlog" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: fake });
  const heads = new Map<string, { commit: string; tree: string }>();
  const started: string[][] = [];
  const ctx = (s: Store = store): DeployCtx => ({
    config,
    store: s,
    env: { HOME: home, KEY: "k" },
    tracker: factory,
    failed: false,
    tally: newTally(),
    seams: {
      clone: async () => null,
      head: async (repo) => heads.get(repo) ?? null,
      commitsAfter: async () => 3,
      descends: async (_r, commit, at) => commit === at,
    },
    life: {
      clock,
      runner: {
        detach: async (argv) => {
          started.push([...argv]);
          return ok(undefined);
        },
      },
    },
  });
  const pass = async (s: Store = store) => {
    for (const name of Object.keys(config.projects ?? {}))
      await runStagingDeploys(ctx(s), name, []);
  };
  const land = (repo: string, n: number) => {
    heads.set(repo, { commit: oid(n), tree: oid(n + 100) });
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
  };
  const finish = (argv: readonly string[], exit: number) => {
    const [, project = "", commit = "", attempt, , output = ""] = argv;
    store.appendDeployResultOnce({ project, commit, attempt: Number(attempt), exit, output });
  };
  const launches = () => store.eventsOfKind("deploy.launch").map((e) => e.data);
  const card = (id: string, landed: number, repo: string) => {
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "t",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /o.txt | assert: ok\n",
      saved_at: 1,
    });
    store.finishLanding({
      card_id: CardId.parse(id),
      commit: oid(landed),
      repo,
      merge_time: 50,
      card_class: "1-3",
      connection: "c",
    });
  };
  return { store, open, ctx, pass, land, finish, launches, card, started, shared, own, fake };
}

describe("projects that share one repo share its deploy", () => {
  test("one launch for the shared head, one for the own repo, and none while the run is open", async () => {
    const w = world();
    w.land(w.shared, 1);
    w.land(w.own, 2);
    await w.pass();
    const first = w.launches();
    expect(first).toHaveLength(2);
    expect(first.filter((l) => SHARED.includes(String(l.project)))).toHaveLength(1);
    expect(first.filter((l) => l.project === "d")).toHaveLength(1);
    await w.pass();
    expect(w.launches()).toHaveLength(2);
    // A result of exit 0 from the project that made the run.
    const run = w.started.find((a) => a[2] === oid(1)) ?? [];
    w.card("C-30", 1, w.shared);
    w.finish(run, 0);
    const ctx = w.ctx();
    for (const project of SHARED) {
      const d = await dueDecision(
        ctx,
        project,
        { repo: w.shared, afterCommits: 1, group: SHARED },
        oid(1),
      );
      expect(d.notWaiting).toEqual([{ card: "C-30", reason: "deployed" }]);
    }
    await w.pass();
    expect(w.launches().filter((l) => l.commit === oid(1))).toHaveLength(1);
  });

  test("two claims of one commit on two store connections give one launch", () => {
    const w = world();
    const other = w.open();
    const one = w.store.claimDeploy("a", oid(1), 1, undefined, undefined, SHARED);
    const two = other.claimDeploy("b", oid(1), 1, undefined, undefined, SHARED);
    expect([one !== null, two !== null]).toEqual([true, false]);
    expect(w.launches()).toHaveLength(1);
    // The same claim with no group lets a second project through: the group is what blocks.
    expect(other.claimDeploy("c", oid(1), 1) !== null).toBe(true);
  });

  test("a failed first run gives one second run for the group, then one repair card", async () => {
    const w = world();
    w.land(w.shared, 1);
    await w.pass();
    w.finish(w.started.at(-1) ?? [], 1);
    await w.pass();
    expect(w.launches().filter((l) => l.commit === oid(1))).toHaveLength(2);
    w.finish(w.started.at(-1) ?? [], 1);
    await w.pass();
    await w.pass();
    expect(w.launches().filter((l) => l.commit === oid(1))).toHaveLength(2);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(1);
    expect(w.store.eventsOfKind("deploy.repair")).toHaveLength(1);
  });

  test("a run with exit 75 runs again once by the group and makes no repair card", async () => {
    const w = world();
    w.land(w.shared, 1);
    await w.pass();
    w.finish(w.started.at(-1) ?? [], DEPLOY_DEFERRED_EXIT);
    await w.pass();
    const runs = w.launches().filter((l) => l.commit === oid(1));
    expect(runs.map((l) => l.attempt)).toEqual([1, 2]);
    await w.pass();
    expect(w.launches().filter((l) => l.commit === oid(1))).toHaveLength(2);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(0);
    expect(w.store.eventsOfKind("deploy.repair")).toHaveLength(0);
  });
});
