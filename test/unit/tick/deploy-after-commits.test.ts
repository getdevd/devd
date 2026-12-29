import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Connection, type ReleaseMode, RepoConfig } from "../../../src/core/config.ts";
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

describe("release.after_commits in the repo config", () => {
  test("a positive whole number parses; 0, -1, 1.5 and a string do not; no field parses", () => {
    const parse = (v: unknown) => RepoConfig.safeParse({ ...BASE, release: { after_commits: v } });
    expect(parse(3).success).toBe(true);
    for (const bad of [0, -1, 1.5, "3"]) expect(parse(bad).success).toBe(false);
    const plain = RepoConfig.safeParse({ ...BASE, release: { mode: "auto" } });
    expect(plain.success).toBe(true);
    expect(plain.data?.release.after_commits).toBe(3);
  });
});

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

describe("the staging run with after_commits", () => {
  test("2 commits after the last deployed one claim no run; 3 claim one of the head", async () => {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2, 3]) w.commit(n);
    w.deployed(1);
    await w.pass();
    expect(w.started).toEqual([]);
    w.commit(4);
    await w.pass();
    expect(w.started.length).toBe(1);
    expect(w.started[0]?.[2]).toBe(oid(4));
  });

  test("1 new commit runs when a landed card with an open post-deploy criterion waits", async () => {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2]) w.commit(n);
    w.deployed(1);
    w.card("C-20", 2, {});
    await w.pass();
    expect(w.started.length).toBe(1);
  });

  test("no run when the waiting card is of another project or not under the head", async () => {
    for (const make of [
      (w: ReturnType<typeof world>) => w.card("C-20", 2, { repo: w.other }),
      (w: ReturnType<typeof world>) => w.card("C-20", 9, {}),
      (w: ReturnType<typeof world>) => w.card("C-20", 2, { text: "1. [unit] only\n" }),
    ]) {
      const w = world({ after_commits: 3 });
      for (const n of [1, 2]) w.commit(n);
      w.deployed(1);
      make(w);
      await w.pass();
      expect(w.started).toEqual([]);
    }
  });

  test("with no deploy result, 3 commits run and 2 do not", async () => {
    const w = world({ after_commits: 3 });
    w.commit(1);
    w.commit(2);
    await w.pass();
    expect(w.started).toEqual([]);
    w.commit(3);
    await w.pass();
    expect(w.started.length).toBe(1);
    expect(w.started[0]?.[2]).toBe(oid(3));
  });

  test("with after_commits unset, it defaults to 3 commits after the last deploy", async () => {
    const w = world({});
    w.commit(1);
    w.deployed(1);
    w.commit(2);
    await w.pass();
    expect(w.started.length).toBe(0);
    w.commit(3);
    w.commit(4);
    await w.pass();
    expect(w.started.length).toBe(1);
  });

  test("a run that has not ended blocks a second run, and mode ask runs none", async () => {
    const w = world({ after_commits: 1 });
    w.commit(1);
    await w.pass();
    w.commit(2);
    w.commit(3);
    await w.pass();
    expect(w.started.length).toBe(1);
    const ask = world({ after_commits: 1, mode: "ask" });
    ask.commit(1);
    await ask.pass();
    expect(ask.started).toEqual([]);
  });
});

describe("which landed cards make a head due", () => {
  /** One commit after the last deployed one, with the card made by `make`. */
  async function run(make: (w: ReturnType<typeof world>) => void): Promise<number> {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2]) w.commit(n);
    w.deployed(1);
    make(w);
    await w.pass();
    return w.started.length;
  }

  test("a card with a completed landing and an open post-deploy criterion makes it due", async () => {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2]) w.commit(n);
    w.deployed(1);
    w.card("C-20", 2, {});
    expect(w.store.listCards().find((c) => c.card_id === "C-20")?.merge_time).toBe(50);
    await w.pass();
    expect(w.started.length).toBe(1);
    expect(w.events("deploy.launch")[0]?.data).toMatchObject({
      reason: "card-waits",
      cards: ["C-20"],
    });
  });

  test("no criterion, PASS, FAIL, not held, another repo or deployed: not due", async () => {
    expect(await run((w) => w.card("C-20", 2, { done: true, verdict: "PASS" }))).toBe(0);
    expect(await run((w) => w.card("C-20", 2, { done: true, text: "1. [unit] x\n" }))).toBe(0);
    expect(await run((w) => w.card("C-20", 2, { text: "1. [unit] x\n" }))).toBe(0);
    expect(await run((w) => w.card("C-20", 2, { verdict: "PASS" }))).toBe(0);
    expect(await run((w) => w.card("C-20", 2, { verdict: "FAIL" }))).toBe(0);
    expect(await run((w) => w.card("C-20", 9, {}))).toBe(0);
    expect(await run((w) => w.card("C-20", 2, { repo: w.other }))).toBe(0);
    expect(
      await run((w) => {
        w.card("C-20", 1, {});
      }),
    ).toBe(0);
  });

  test("a Done card that waits on a deploy makes it due, with or without the Done event", async () => {
    for (const done of [true, false]) {
      const w = world({ after_commits: 3 });
      for (const n of [1, 2]) w.commit(n);
      w.deployed(1);
      w.card("C-20", 2, { done, waits: true });
      await w.pass();
      expect(w.started.length).toBe(1);
      expect(w.events("deploy.launch")[0]?.data).toMatchObject({
        reason: "card-waits",
        cards: ["C-20"],
      });
      expect(w.events("deploy.not-due")).toEqual([]);
    }
  });

  test("a CANNOT_JUDGE verdict keeps the wait", async () => {
    expect(await run((w) => w.card("C-20", 2, { verdict: "CANNOT_JUDGE" }))).toBe(1);
  });

  test("a verifier's wait makes it due without a criterion, until its commit is deployed", async () => {
    const text = "1. [unit] x\n";
    expect(await run((w) => w.card("C-20", 2, { text, waits: true }))).toBe(1);
    const w = world({ after_commits: 3 });
    for (const n of [1, 2, 3]) w.commit(n);
    w.card("C-20", 2, { text, waits: true });
    w.deployed(2);
    w.commit(4);
    await w.pass();
    expect(w.started).toEqual([]);
  });
});

describe("deploy.not-due", () => {
  test("one event for a head, with the cards that do not wait; a waiting card then launches", async () => {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2]) w.commit(n);
    w.deployed(1);
    w.card("C-20", 2, { text: "1. [unit] x\n" });
    w.card("C-21", 2, { verdict: "PASS" });
    for (let i = 0; i < 5; i++) await w.pass();
    expect(w.started).toEqual([]);
    const seen = w.events("deploy.not-due");
    expect(seen.length).toBe(1);
    expect(seen[0]?.data).toMatchObject({
      project: "p",
      commit: oid(2),
      count: 1,
      threshold: 3,
      since: oid(1),
    });
    expect(seen[0]?.data.cards).toEqual(
      expect.arrayContaining([
        { card: "C-20", reason: "no-post-deploy" },
        { card: "C-21", reason: "verdict" },
      ]),
    );
    w.commit(3);
    await w.pass();
    expect(w.events("deploy.not-due").length).toBe(2);
    w.card("C-22", 3, {});
    await w.pass();
    expect(w.started.length).toBe(1);
    expect(w.events("deploy.launch")[0]?.data).toMatchObject({
      reason: "card-waits",
      cards: ["C-22"],
    });
  });

  test("at the count the reason is commit-count and the waiting card is listed", async () => {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2, 3, 4]) w.commit(n);
    w.deployed(1);
    w.card("C-20", 2, {});
    await w.pass();
    expect(w.events("deploy.launch")[0]?.data).toMatchObject({
      reason: "commit-count",
      cards: ["C-20"],
    });
    expect(w.events("deploy.not-due")).toEqual([]);
  });
});

describe("a rollback", () => {
  test("a successful deploy that holds the card ends its wait, though a later result is older", async () => {
    const w = world({ after_commits: 3 });
    for (const n of [1, 2, 3]) w.commit(n);
    w.deployed(2);
    w.deployed(1);
    w.card("C-20", 2, {});
    await w.pass();
    expect(w.started).toEqual([]);
  });
});
