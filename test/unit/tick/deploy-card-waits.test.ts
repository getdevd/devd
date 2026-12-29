import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection, ReleaseMode } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type DeployCtx, runStagingDeploys } from "../../../src/tick/deploy-run.ts";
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
const USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
};
const BASE = { lint: ["l"], test: ["t"], test_report: "r.xml" };

/** A project whose default branch history is `history`, oldest first; the head is the last. */
function world(release: { mode?: ReleaseMode; after_commits?: number }) {
  const clock = new FakeClock(1_000);
  const home = tempDir();
  const s = Store.open(join(home, "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  const store = s.value;
  const repos: Record<string, string> = {};
  const makeRepo = () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({
        ...BASE,
        release: { mode: "auto", staging_command: ["deploy"], ...release },
      }),
    );
    return repo;
  };
  const repo = makeRepo();
  repos.p = repo;
  const other = makeRepo();
  const history: number[] = [];
  const started: string[][] = [];
  const { factory } = fakeFactory({ c: new FakeTracker([]) });
  const idx = (c: string) => history.findIndex((n) => oid(n) === c);
  const ctx = (): DeployCtx => ({
    config: { connections: { c: connection }, projects: { p: { repo, connection: "c" } } },
    store,
    env: { HOME: home },
    tracker: factory,
    failed: false,
    tally: newTally(),
    seams: {
      clone: async () => null,
      head: async () => {
        const n = history.at(-1);
        return n === undefined ? null : { commit: oid(n), tree: oid(n + 100) };
      },
      commitsAfter: async (_r, head, since) => idx(head) - (since === null ? -1 : idx(since)),
      descends: async (_r, commit, deployed) => idx(commit) >= 0 && idx(commit) <= idx(deployed),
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
  const commit = (n: number) => {
    history.push(n);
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
  /** Marks the commit as deployed with a stored result. */
  const deployed = (n: number) =>
    store.appendDeployResultOnce({
      project: "p",
      commit: oid(n),
      attempt: 1,
      exit: 0,
      output: "o",
    });
  const pass = async () => runStagingDeploys(ctx(), "p", []);
  /** A card landed through the store's own landing write, as on HQ. */
  const card = (
    id: string,
    landed: number,
    o: {
      repo?: string;
      done?: boolean;
      text?: string;
      verdict?: "PASS" | "FAIL" | "CANNOT_JUDGE";
      waits?: boolean;
    },
  ) => {
    const cardId = CardId.parse(id);
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "t",
      description:
        o.text ??
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: it works\n",
      saved_at: 1,
    });
    store.finishLanding({
      card_id: cardId,
      commit: oid(landed),
      repo: o.repo ?? repo,
      merge_time: 50,
      card_class: "1-3",
      connection: "c",
    });
    if (o.waits === true)
      store.appendEvent("verify.waits", { card: id, commit: oid(landed), surface: null, why: "w" });
    if (o.verdict !== undefined)
      store.recordPmvVerdict(
        {
          card_id: cardId,
          commit_sha: oid(landed),
          verdict: o.verdict,
          criteria: JSON.stringify([{ n: 1, verdict: o.verdict, evidence: "e" }]),
        },
        USAGE,
      );
    if (o.done === true) store.appendEvent("card.done", { card: id });
  };
  const events = (kind: string) => store.eventsOfKind(kind);
  return { commit, deployed, pass, started, card, other, history, events, ctx, store, repo };
}

describe("a Done card that waits on a deploy", () => {
  test("one pass with count 2 of 3 writes one card-waits launch and no not-due", async () => {
    for (const done of [true, false]) {
      const w = world({ after_commits: 3 });
      for (const n of [1, 2, 3]) w.commit(n);
      w.deployed(1);
      w.card("C-20", 3, { done, waits: true, text: "1. [unit] x\n" });
      await w.pass();
      expect(w.started.length).toBe(1);
      const launches = w.events("deploy.launch");
      expect(launches.length).toBe(1);
      expect(launches[0]?.data).toMatchObject({ reason: "card-waits", cards: ["C-20"] });
      expect(w.events("deploy.not-due")).toEqual([]);
    }
  });

  test("a Done card with a verdict does not make the head due and is listed with its reason", async () => {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2, 3]) w.commit(n);
    w.deployed(1);
    w.card("C-20", 3, { done: true, verdict: "PASS" });
    await w.pass();
    expect(w.started).toEqual([]);
    expect(w.events("deploy.not-due")[0]?.data).toMatchObject({
      cards: [{ card: "C-20", reason: "verdict" }],
    });
  });
});
