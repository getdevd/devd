import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection, ReleaseMode } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type DeployCtx, runStagingDeploys } from "../../../src/tick/deploy-run.ts";
import { escalate } from "../../../src/tick/escalate.ts";
import { type FlagWritten, newTally } from "../../../src/tick/pass.ts";
import { compareCards, DEFAULT_RANK_KEYS, orderReady } from "../../../src/trackers/rank.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

const LOST_MS = 3 * 3_600_000 + 10 * 60_000;
const HEX = "0123456789abcdef";
/** A full git object id made of one hex digit. */
const oid = (n: number) => (HEX[n] ?? "0").repeat(40);

type Head = { commit: string; tree: string };
type Release = { mode: ReleaseMode; staging_command?: string[] };

const STATES = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-done", name: "Done", type: "completed" },
];
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "KEY",
  states: { ready: "Backlog", in_progress: "Backlog", in_review: "Backlog", done: "Done" },
};

function world(hq = true) {
  const clock = new FakeClock(1_000);
  const home = tempDir();
  const path = join(home, "devd.db");
  const open = () => {
    const s = Store.open(path, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  const store = open();
  const projects: Record<string, { repo: string; connection: string }> = {};
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const heads = new Map<string, Head>();
  const clones: { repo: string; dir: string; branch?: string; commit?: string }[] = [];
  const started: string[][] = [];
  const sent: string[][] = [];
  const counts = { heads: 0 };
  const disk = { freeBytes: 40 * 1024 ** 3 };
  /** A project with a repo that holds the given release settings. */
  const project = (name: string, release: Release): string => {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({ lint: ["l"], test: ["t"], test_report: "r.xml", release }),
    );
    projects[name] = { repo, connection: "c" };
    return repo;
  };
  const config = (): Config => ({
    connections: { c: connection },
    projects,
    ...(hq ? {} : { hq: { host: "h", user: "u", key: "/k" } }),
  });
  const ctx = (s: Store = store): DeployCtx => ({
    config: config(),
    store: s,
    env: { HOME: home, KEY: "k" },
    tracker: factory,
    failed: false,
    tally: newTally(),
    seams: {
      clone: async (repo, dir, at) => {
        clones.push({ repo, dir, ...at });
        return null;
      },
      head: async (repo) => {
        counts.heads++;
        return heads.get(repo) ?? null;
      },
      commitsAfter: async () => 3,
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
  /** One pass of the rule over every project; the flags it handed on. */
  const pass = async (s: Store = store): Promise<FlagWritten[]> => {
    const flags: FlagWritten[] = [];
    for (const name of Object.keys(projects)) await runStagingDeploys(ctx(s), name, flags);
    return flags;
  };
  /** Lands a commit on the default branch of the project's repo. */
  const land = (name: string, n: number, verified: "full" | "static" | "fail" | "none"): Head => {
    const head = { commit: oid(n), tree: oid(n + 8) };
    heads.set(projects[name]?.repo ?? "", head);
    if (verified !== "none")
      store.putVerification(
        {
          card_id: CardId.parse(`C-${n}`),
          base_commit: oid(0),
          tree_id: head.tree,
          passed: verified !== "fail",
          verified_at: clock.now(),
          result: {},
        },
        verified === "static" ? "static" : "full",
      );
    return head;
  };
  /** Ends a started run as the detached process does. */
  const finish = (argv: readonly string[], exit: number) => {
    const [, name = "", commit = "", attempt, , output = ""] = argv;
    store.appendDeployResultOnce({
      project: name,
      commit,
      attempt: Number(attempt),
      exit,
      output,
    });
  };
  /** Runs the escalation over the flags of a pass, with a counted `tell`. */
  const tellAbout = async (name: string, flags: FlagWritten[]) => {
    await escalate(
      name,
      {
        store,
        tell: async (argv) => {
          sent.push([...argv]);
          return { disk, exitCode: 0, stdout: "", stderr: "" };
        },
        escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
        life: { clock },
        tally: { notices: 0 },
      },
      flags,
      () => {},
    );
  };
  const evs = (k: string) => store.eventsOfKind(k).map((e) => e.data);
  /** Ends the newest started run with the exit code, then runs one pass. */
  const end = async (exit: number, s: Store = store) => {
    finish(started.at(-1) ?? [], exit);
    await pass(s);
  };
  /** Lands a verified commit and fails both of its runs. */
  const failTwice = async (name: string, n: number): Promise<Head> => {
    const head = land(name, n, "full");
    await pass();
    await end(1);
    await end(1);
    return head;
  };
  const creates = () => fake.calls.filter((c) => c.op === "createCard");
  const comments = () => fake.calls.filter((c) => c.op === "comment");
  return {
    fake,
    disk,
    end,
    failTwice,
    creates,
    comments,
    clock,
    home,
    store,
    open,
    project,
    land,
    pass,
    finish,
    tellAbout,
    evs,
    clones,
    started,
    sent,
    counts,
  };
}

describe("the staging deploy rule", () => {
  test("two projects each get one launch that runs their own command at the landed commit", async () => {
    const w = world();
    const repoA = w.project("a", { mode: "merge", staging_command: ["deploy-a", "--env", "s"] });
    const repoB = w.project("b", { mode: "merge", staging_command: ["deploy-b"] });
    const a = w.land("a", 1, "full");
    const b = w.land("b", 2, "full");
    await w.pass();
    expect(w.evs("deploy.launch")).toEqual([
      { project: "a", commit: a.commit, attempt: 1, reason: "commit-count", cards: [] },
      { project: "b", commit: b.commit, attempt: 1, reason: "commit-count", cards: [] },
    ]);
    expect(w.clones.map((c) => [c.repo, c.branch, c.commit])).toEqual([
      [repoA, "main", a.commit],
      [repoB, "main", b.commit],
    ]);
    const dirA = join(w.home, ".devd", "deploy", "a", `${a.commit}-1`);
    const dirB = join(w.home, ".devd", "deploy", "b", `${b.commit}-1`);
    expect(w.clones.map((c) => c.dir)).toEqual([join(dirA, "clone"), join(dirB, "clone")]);
    expect(readFileSync(join(dirA, ".devd-temp"), "utf8")).toBe("owner=deploy\ncreated=1\n");
    // The command is not an argument: the started process reads it from the repo config.
    expect(w.started).toEqual([
      ["deploy-exec", "a", a.commit, "1", join(dirA, "clone"), join(dirA, "output.txt")],
      ["deploy-exec", "b", b.commit, "1", join(dirB, "clone"), join(dirB, "output.txt")],
    ]);
  });

  test("a command with a dollar sign never reaches the detach arguments", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["sh", "-c", "echo $TOKEN", "$HOME"] });
    w.land("a", 1, "full");
    await w.pass();
    expect(w.started).toHaveLength(1);
    expect(w.started.flat().some((x) => x.includes("$"))).toBe(false);
  });

  test("a project name with a dollar sign starts nothing and ends with exit -1", async () => {
    const w = world();
    w.project("a$HOME", { mode: "merge", staging_command: ["deploy-a"] });
    w.land("a$HOME", 1, "full");
    await w.pass();
    expect(w.started).toHaveLength(0);
    expect(w.clones).toHaveLength(0);
    expect(w.evs("deploy.result").map((e) => [e.project, e.exit])).toEqual([["a$HOME", -1]]);
  });

  test("mode auto runs the command too", async () => {
    const w = world();
    w.project("a", { mode: "auto", staging_command: ["deploy-a"] });
    w.land("a", 1, "full");
    await w.pass();
    expect(w.evs("deploy.launch")).toHaveLength(1);
    expect(w.started).toHaveLength(1);
  });

  test("a repo with no command gets no launch", async () => {
    const w = world();
    w.project("a", { mode: "merge" });
    w.project("b", { mode: "merge", staging_command: ["deploy-b"] });
    w.land("a", 1, "full");
    w.land("b", 2, "full");
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch").map((e) => e.project)).toEqual(["b"]);
    expect(w.evs("tick.flag")).toHaveLength(0);
    // The repo with no command costs no git read.
    expect(w.counts.heads).toBe(1);
  });

  test("mode ask with a command gets no launch", async () => {
    const w = world();
    w.project("a", { mode: "ask", staging_command: ["deploy-a"] });
    w.land("a", 1, "full");
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch")).toHaveLength(0);
    expect(w.evs("tick.flag")).toHaveLength(0);
    expect(w.counts.heads).toBe(0);
    expect(w.started).toHaveLength(0);
  });

  test("a worker runs no deploy", async () => {
    const w = world(false);
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    w.land("a", 1, "full");
    await w.pass();
    expect(w.evs("deploy.launch")).toHaveLength(0);
    expect(w.counts.heads).toBe(0);
  });

  const unverified: ("fail" | "static" | "none")[] = ["fail", "static", "none"];
  for (const verified of unverified) {
    test(`a head with no full PASS (${verified}) gets no launch and one flag in three passes`, async () => {
      const w = world();
      w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
      const head = w.land("a", 1, verified);
      const handed: FlagWritten[][] = [];
      for (let i = 0; i < 3; i++) handed.push(await w.pass());
      expect(w.evs("deploy.launch")).toHaveLength(0);
      expect(w.started).toHaveLength(0);
      expect(w.clones).toHaveLength(0);
      const flags = w.evs("tick.flag");
      expect(flags).toHaveLength(1);
      expect(flags[0]?.key).toBe(`deploy-unverified:a:${head.commit}`);
      expect(String(flags[0]?.text)).toContain(head.commit);
      // Every pass hands the flag on, so the escalation can go to the next level.
      expect(handed.map((f) => f.map((x) => x.key))).toEqual([
        [`deploy-unverified:a:${head.commit}`],
        [`deploy-unverified:a:${head.commit}`],
        [`deploy-unverified:a:${head.commit}`],
      ]);
    });
  }

  test("a full PASS that only a worker's verify event proves gets a launch", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    const head = w.land("a", 1, "none");
    w.store.appendEvent("verify.attempt", {
      card: "C-1",
      attempt: 2,
      outcome: "passed",
      tree: head.tree,
      stage: "full",
    });
    await w.pass();
    expect(w.evs("deploy.launch")).toEqual([
      { project: "a", commit: head.commit, attempt: 1, reason: "commit-count", cards: [] },
    ]);
    expect(w.evs("tick.flag")).toHaveLength(0);
  });

  const noProof: Record<string, string>[] = [
    { outcome: "passed", stage: "static" },
    { outcome: "failed", stage: "full" },
    { outcome: "inconclusive", stage: "full" },
    // An event from before the stage field proves nothing.
    { outcome: "passed" },
  ];
  for (const fields of noProof) {
    test(`a verify event with ${JSON.stringify(fields)} gets the flag and no launch`, async () => {
      const w = world();
      w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
      const head = w.land("a", 1, "none");
      w.store.appendEvent("verify.attempt", {
        card: "C-1",
        attempt: 1,
        tree: head.tree,
        ...fields,
      });
      // A full PASS of another tree is no proof either.
      w.store.appendEvent("verify.attempt", {
        card: "C-2",
        attempt: 1,
        outcome: "passed",
        tree: oid(7),
        stage: "full",
      });
      for (let i = 0; i < 3; i++) await w.pass();
      expect(w.evs("deploy.launch")).toHaveLength(0);
      expect(w.evs("tick.flag").map((e) => e.key)).toEqual([`deploy-unverified:a:${head.commit}`]);
    });
  }

  test("a new unverified head gets its own flag", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    w.land("a", 1, "none");
    await w.pass();
    w.land("a", 2, "none");
    await w.pass();
    await w.pass();
    expect(w.evs("tick.flag").map((e) => e.key)).toEqual([
      `deploy-unverified:a:${oid(1)}`,
      `deploy-unverified:a:${oid(2)}`,
    ]);
  });

  test("a landing during a run waits for the result, then the new head gets one launch", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    const first = w.land("a", 1, "full");
    await w.pass();
    expect(w.counts.heads).toBe(1);
    const second = w.land("a", 2, "full");
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch")).toHaveLength(1);
    expect(w.started).toHaveLength(1);
    // An open run costs no git read.
    expect(w.counts.heads).toBe(1);
    w.finish(w.started[0] ?? [], 0);
    await w.pass();
    expect(w.evs("deploy.launch")).toEqual([
      { project: "a", commit: first.commit, attempt: 1, reason: "commit-count", cards: [] },
      { project: "a", commit: second.commit, attempt: 1, reason: "commit-count", cards: [] },
    ]);
    expect(w.started[1]?.[2]).toBe(second.commit);
    w.finish(w.started[1] ?? [], 0);
    // A commit that deployed with exit 0 is never launched again, as head or after a revert.
    for (let i = 0; i < 3; i++) await w.pass();
    w.land("a", 1, "none");
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch")).toHaveLength(2);
    expect(w.started).toHaveLength(2);
    expect(w.evs("tick.flag")).toHaveLength(0);
  });

  test("a run of one project does not hold the launch of another", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    w.project("b", { mode: "merge", staging_command: ["deploy-b"] });
    w.land("a", 1, "full");
    await w.pass();
    w.land("b", 2, "full");
    await w.pass();
    expect(w.evs("deploy.launch").map((e) => e.project)).toEqual(["a", "b"]);
  });

  test("a run that ends with exit 0 sends no message", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    w.land("a", 1, "full");
    await w.tellAbout("a", await w.pass());
    w.finish(w.started[0] ?? [], 0);
    for (let i = 0; i < 3; i++) await w.tellAbout("a", await w.pass());
    expect(w.evs("deploy.result")).toHaveLength(1);
    expect(w.sent).toHaveLength(0);
    expect(w.evs("tick.flag")).toHaveLength(0);
  });

  test("a lost run gets one result with exit -1, and the next head gets a launch", async () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    const first = w.land("a", 1, "full");
    await w.pass();
    w.clock.advance(LOST_MS - 1);
    await w.pass();
    expect(w.evs("deploy.result")).toHaveLength(0);
    w.clock.advance(1);
    await w.pass();
    const output = join(w.home, ".devd", "deploy", "a", `${first.commit}-1`, "output.txt");
    expect(w.evs("deploy.result")).toEqual([
      { project: "a", commit: first.commit, attempt: 1, exit: -1, output },
    ]);
    expect(readFileSync(output, "utf8")).toBe("the deploy run was lost\n");
    // The lost commit gets its one retry; a later landing gets a launch when that ends.
    const second = w.land("a", 2, "full");
    await w.pass();
    await w.pass();
    expect(w.evs("deploy.launch").map((e) => [e.commit, e.attempt])).toEqual([
      [first.commit, 1],
      [first.commit, 2],
    ]);
    await w.end(0);
    await w.pass();
    expect(w.evs("deploy.launch").map((e) => [e.commit, e.attempt])).toEqual([
      [first.commit, 1],
      [first.commit, 2],
      [second.commit, 1],
    ]);
    expect(w.evs("deploy.result")).toHaveLength(2);
  });

  test("a failed clone ends the run with exit -1 and the error saved", async () => {
    const w = world();
    const repo = w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    const head = w.land("a", 1, "full");
    const ctx: DeployCtx = {
      config: { projects: { a: { repo } } },
      store: w.store,
      env: { HOME: w.home },
      tracker: () => w.fake,
      failed: false,
      tally: newTally(),
      seams: {
        clone: async () => "boom-clone",
        head: async () => head,
        commitsAfter: async () => 3,
      },
      life: { clock: w.clock, runner: { detach: async () => ok(undefined) } },
    };
    await runStagingDeploys(ctx, "a", []);
    expect(w.evs("deploy.launch")).toHaveLength(1);
    const results = w.evs("deploy.result");
    expect(results).toHaveLength(1);
    expect(results[0]?.exit).toBe(-1);
    expect(readFileSync(String(results[0]?.output), "utf8")).toBe("boom-clone\n");
    // The retry fails the same way, and the commit gets no third run.
    for (let i = 0; i < 3; i++) await runStagingDeploys(ctx, "a", []);
    expect(w.evs("deploy.launch").map((e) => e.attempt)).toEqual([1, 2]);
    expect(w.evs("deploy.result").map((e) => e.exit)).toEqual([-1, -1]);
    // A project with no connection gets no card.
    expect(w.fake.calls).toHaveLength(0);
  });

  test("of two stores that claim the same commit, one gets the run", async () => {
    const w = world();
    const other = w.open();
    const claims = [w.store.claimDeploy("a", oid(1)), other.claimDeploy("a", oid(1))];
    expect(claims.filter((c) => c !== null)).toHaveLength(1);
    // A second commit waits while the first run is open, on either store.
    expect(other.claimDeploy("a", oid(2))).toBeNull();
    expect(w.store.claimDeploy("b", oid(2))).not.toBeNull();
    w.store.appendDeployResultOnce({
      project: "a",
      commit: oid(1),
      attempt: 1,
      exit: 0,
      output: "o",
    });
    expect(
      w.store.appendDeployResultOnce({
        project: "a",
        commit: oid(1),
        attempt: 1,
        exit: 1,
        output: "o",
      }),
    ).toBe(false);
    expect(other.claimDeploy("a", oid(1))).toBeNull();
    expect(other.claimDeploy("a", oid(2))).not.toBeNull();
    expect(w.evs("deploy.launch")).toHaveLength(3);
    other.close();
  });

  test("of two stores that claim the retry of a failed run, one gets it", async () => {
    const w = world();
    const other = w.open();
    w.store.claimDeploy("a", oid(1));
    // The retry waits for the result of the first run.
    expect(other.claimDeploy("a", oid(1), 2)).toBeNull();
    w.store.appendDeployResultOnce({
      project: "a",
      commit: oid(1),
      attempt: 1,
      exit: 1,
      output: "o",
    });
    const claims = [w.store.claimDeploy("a", oid(1), 2), other.claimDeploy("a", oid(1), 2)];
    expect(claims.filter((c) => c !== null)).toEqual([
      { project: "a", commit: oid(1), attempt: 2 },
    ]);
    other.close();
  });
});

describe("a failed staging deploy", () => {
  const setup = () => {
    const w = world();
    w.project("a", { mode: "merge", staging_command: ["deploy-a"] });
    w.project("b", { mode: "merge", staging_command: ["deploy-b"] });
    return w;
  };
  const dir = (w: ReturnType<typeof world>, name: string, commit: string, attempt: number) =>
    join(w.home, ".devd", "deploy", name, `${commit}-${attempt}`);

  test("criterion 1: the first result with exit 1 starts attempt 2 of the same commit and files no card", async () => {
    const w = setup();
    const head = w.land("a", 1, "full");
    await w.pass();
    await w.end(1);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch")).toEqual([
      { project: "a", commit: head.commit, attempt: 1, reason: "commit-count", cards: [] },
      { project: "a", commit: head.commit, attempt: 2 },
    ]);
    const second = dir(w, "a", head.commit, 2);
    expect(w.started[1]).toEqual([
      "deploy-exec",
      "a",
      head.commit,
      "2",
      join(second, "clone"),
      join(second, "output.txt"),
    ]);
    expect(w.clones[1]?.commit).toBe(head.commit);
    expect(w.fake.calls).toHaveLength(0);
    expect(w.evs("deploy.repair")).toHaveLength(0);
    expect(w.evs("tick.error")).toHaveLength(0);
  });

  test("criterion 1: a retry that ends with exit 0 files no card and starts no third run", async () => {
    const w = setup();
    w.land("a", 1, "full");
    await w.pass();
    await w.end(1);
    await w.end(0);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch")).toHaveLength(2);
    expect(w.fake.calls).toHaveLength(0);
  });

  test("criterion 2: a second result with exit 1 files one urgent bug card in the project and starts no third launch", async () => {
    const w = setup();
    const head = await w.failTwice("a", 1);
    // Later passes, also of a store opened after a restart, file nothing more.
    const restarted = w.open();
    for (let i = 0; i < 3; i++) await w.pass();
    for (let i = 0; i < 3; i++) await w.pass(restarted);
    restarted.close();
    const output = join(dir(w, "a", head.commit, 2), "output.txt");
    expect(w.creates()).toEqual([
      {
        op: "createCard",
        title: `Repair the staging deploy of a: exit code 1 at commit ${head.commit}`,
        description: [
          "## Goal",
          "",
          "Make the staging command of project a end with exit code 0.",
          "",
          "The command failed 2 times at the same commit.",
          `Commit: ${head.commit}`,
          "Exit code: 1",
          `Output: ${output}`,
        ].join("\n"),
        kind: "bug",
        priority: "urgent",
        project: "a",
        milestone: null,
      },
    ]);
    expect(w.comments()).toHaveLength(0);
    expect(w.evs("deploy.repair")).toEqual([
      { project: "a", card: "FAKE-100", commit: head.commit },
    ]);
    expect(w.evs("deploy.launch").map((e) => [e.commit, e.attempt])).toEqual([
      [head.commit, 1],
      [head.commit, 2],
    ]);
    expect(w.started).toHaveLength(2);
  });

  test("criterion 2: a card the tracker refuses is an error of the pass, and the next pass files it", async () => {
    const w = setup();
    w.fake.failOps.add("createCard");
    await w.failTwice("a", 1);
    expect(w.evs("deploy.repair")).toHaveLength(0);
    expect(w.evs("tick.error").map((e) => [e.project, e.stage])).toEqual([["a", "card"]]);
    w.fake.failOps.clear();
    await w.pass();
    await w.pass();
    expect(w.evs("deploy.repair")).toHaveLength(1);
    expect(w.fake.cards.size).toBe(1);
  });

  test("criterion 3: a failed later commit files no second card and adds one comment to the open card", async () => {
    const w = setup();
    await w.failTwice("a", 1);
    const later = await w.failTwice("a", 2);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.creates()).toHaveLength(1);
    const output = join(dir(w, "a", later.commit, 2), "output.txt");
    expect(w.comments()).toEqual([
      {
        op: "comment",
        id: "FAKE-100",
        body: [
          "The staging command failed at a later commit.",
          `Commit: ${later.commit}`,
          "Exit code: 1",
          `Output: ${output}`,
        ].join("\n"),
      },
    ]);
    // With the card closed, the next failed commit gets a new card.
    await w.fake.setState(LinearId.parse("FAKE-100"), "s-done");
    await w.failTwice("a", 3);
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.creates()).toHaveLength(2);
    expect(w.comments()).toHaveLength(1);
    expect(w.evs("deploy.repair").map((e) => e.card)).toEqual(["FAKE-100", "FAKE-100", "FAKE-101"]);
  });

  /** Makes the next append of a `deploy.repair` record throw, as a pass that stops there. */
  const stopBeforeRecord = () => {
    const append = Store.prototype.appendEvent;
    const spy = spyOn(Store.prototype, "appendEvent").mockImplementation(function (
      this: Store,
      ...args: Parameters<typeof append>
    ) {
      if (args[0] !== "deploy.repair") return Reflect.apply(append, this, args);
      spy.mockRestore();
      throw new Error("stopped");
    });
  };

  test("a pass that stops after the card is created and before its record files no second card", async () => {
    const w = setup();
    const head = w.land("a", 1, "full");
    await w.pass();
    await w.end(1);
    stopBeforeRecord();
    await expect(w.end(1)).rejects.toThrow("stopped");
    expect(w.fake.cards.size).toBe(1);
    expect(w.evs("deploy.repair")).toHaveLength(0);
    const restarted = w.open();
    for (let i = 0; i < 3; i++) await w.pass(restarted);
    restarted.close();
    expect(w.creates()).toHaveLength(1);
    expect(w.fake.cards.size).toBe(1);
    expect(w.comments()).toHaveLength(0);
    expect(w.evs("deploy.repair")).toEqual([
      { project: "a", card: "FAKE-100", commit: head.commit },
    ]);
  });

  test("a pass that stops after the comment is added and before its record adds no second comment", async () => {
    const w = setup();
    await w.failTwice("a", 1);
    const later = w.land("a", 2, "full");
    await w.pass();
    await w.end(1);
    stopBeforeRecord();
    await expect(w.end(1)).rejects.toThrow("stopped");
    expect(w.fake.comments).toHaveLength(1);
    expect(w.evs("deploy.repair")).toHaveLength(1);
    const restarted = w.open();
    for (let i = 0; i < 3; i++) await w.pass(restarted);
    restarted.close();
    expect(w.comments()).toHaveLength(1);
    expect(w.creates()).toHaveLength(1);
    expect(w.evs("deploy.repair").map((e) => [e.card, e.commit])).toEqual([
      ["FAKE-100", oid(1)],
      ["FAKE-100", later.commit],
    ]);
  });

  for (const exit of [1, 0]) {
    test(`a tracker failure for one commit that spans the retry of the next (exit ${exit}): each failure is on the card once`, async () => {
      const w = setup();
      w.fake.failOps.add("createCard");
      const first = await w.failTwice("a", 1);
      const next = w.land("a", 2, "full");
      await w.pass();
      await w.end(1);
      await w.end(exit);
      expect(w.fake.cards.size).toBe(0);
      w.fake.failOps.clear();
      for (let i = 0; i < 3; i++) await w.pass();
      expect(w.fake.cards.size).toBe(1);
      const card = await w.fake.card(LinearId.parse("FAKE-100"));
      expect(card.ok && card.value.description).toContain(`Commit: ${first.commit}`);
      const failed = exit === 0 ? [first.commit] : [first.commit, next.commit];
      expect(w.evs("deploy.repair").map((e) => [e.card, e.commit])).toEqual(
        failed.map((commit) => ["FAKE-100", commit]),
      );
      expect(w.fake.comments.map((c) => c.body.includes(`Commit: ${next.commit}`))).toEqual(
        exit === 0 ? [] : [true],
      );
    });
  }

  test("criterion 4: with the default rank keys the repair card comes before every ready card outside the urgent group", async () => {
    const w = setup();
    await w.failTwice("a", 1);
    const read = await w.fake.card(LinearId.parse("FAKE-100"));
    if (!read.ok) throw new Error(read.error.kind);
    // The fake keeps the filed type beside the card.
    const kind = w.fake.kinds.get("FAKE-100") ?? null;
    const repair = { ...read.value, kind, projectId: "p1" };
    expect([repair.priority, repair.kind]).toEqual([1, "bug"]);
    // Each other card is the best of its group: current milestone, old, and not urgent.
    const other = (n: number, over: Partial<typeof repair>) => ({
      ...repair,
      id: LinearId.parse(`FAKE-${n}`),
      priority: 0,
      kind: null,
      milestone: "M1",
      milestoneOrder: 1,
      createdAt: -1,
      ...over,
    });
    const blocked = { id: LinearId.parse("FAKE-9"), open: true, started: false };
    const others = [
      other(1, { priority: 2, kind: "bug" }),
      other(2, { priority: 2, kind: "feature", blocks: [blocked, blocked] }),
      other(3, { kind: "bug", blocks: [blocked] }),
      other(4, { priority: 3 }),
      other(5, {}),
    ];
    const current = new Map([["p1", "M1"]]);
    for (const o of others)
      expect(compareCards(repair, o, current, DEFAULT_RANK_KEYS)).toBeLessThan(0);
    expect(orderReady([...others, repair], current)[0]?.id).toBe(repair.id);
  });

  test("criterion 5: after the failure, a landing with a full PASS gets one launch of the new head", async () => {
    const w = setup();
    const first = await w.failTwice("a", 1);
    const next = w.land("a", 2, "full");
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch")).toEqual([
      { project: "a", commit: first.commit, attempt: 1, reason: "commit-count", cards: [] },
      { project: "a", commit: first.commit, attempt: 2 },
      { project: "a", commit: next.commit, attempt: 1, reason: "commit-count", cards: [] },
    ]);
    expect(w.started[2]?.[2]).toBe(next.commit);
  });

  test("criterion 6: a failure in one project files no card in the other and stops no run of the other", async () => {
    const w = setup();
    const a = w.land("a", 1, "full");
    const b = w.land("b", 2, "full");
    await w.pass();
    const [runA = [], runB = []] = w.started;
    w.finish(runA, 1);
    await w.pass();
    // The run of b is still open while a fails a second time.
    w.finish(w.started[2] ?? [], 1);
    await w.pass();
    expect(w.creates().map((c) => c.op === "createCard" && c.project)).toEqual(["a"]);
    expect(w.evs("deploy.result").map((e) => e.project)).toEqual(["a", "a"]);
    w.finish(runB, 0);
    const next = w.land("b", 3, "full");
    for (let i = 0; i < 3; i++) await w.pass();
    expect(w.evs("deploy.launch").filter((e) => e.project === "b")).toEqual([
      { project: "b", commit: b.commit, attempt: 1, reason: "commit-count", cards: [] },
      { project: "b", commit: next.commit, attempt: 1, reason: "commit-count", cards: [] },
    ]);
    expect(w.evs("deploy.launch").filter((e) => e.project === "a")).toEqual([
      { project: "a", commit: a.commit, attempt: 1, reason: "commit-count", cards: [] },
      { project: "a", commit: a.commit, attempt: 2 },
    ]);
    expect(w.creates()).toHaveLength(1);
    expect(w.evs("deploy.repair").map((e) => e.project)).toEqual(["a"]);
    expect(w.comments()).toHaveLength(0);
  });
});

/** Stores the disk reading of HQ that the resource gate reads. */
function readDisk(store: Store, availableBytes: number): void {
  store.appendEvent("machine.disk-read", {
    machine: "hq",
    percent: 50,
    available_bytes: availableBytes,
    critical: availableBytes < 15 * 1024 ** 3,
  });
}

test("defers disk pressure before claiming a release attempt and resumes after recovery", async () => {
  const w = world();
  w.project("p", { mode: "merge", staging_command: ["release"] });
  w.land("p", 1, "full");
  readDisk(w.store, 14 * 1024 ** 3);
  await w.pass();
  await w.pass();
  expect(w.store.eventsOfKind("deploy.launch")).toHaveLength(0);
  expect(w.store.eventsOfKind("job.deferred").map((e) => e.data.reason)).toEqual(["disk"]);

  readDisk(w.store, 15 * 1024 ** 3);
  await w.pass();
  expect(w.store.eventsOfKind("deploy.launch").map((e) => e.data.attempt)).toEqual([1]);
  w.finish(w.started[0] ?? [], 1);

  readDisk(w.store, 14 * 1024 ** 3);
  await w.pass();
  expect(w.store.eventsOfKind("deploy.launch")).toHaveLength(1);
  readDisk(w.store, 30 * 1024 ** 3);
  await w.pass();
  expect(
    w.store
      .eventsOfKind("deploy.launch")
      .map((e) => e.data.attempt)
      .sort(),
  ).toEqual([1, 2]);
});
