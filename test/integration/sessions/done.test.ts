import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CardId } from "../../../src/core/ids.ts";
import { engineerRepo, ID1, ID2 } from "../../helpers/engineer-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Each git child has a 60 s deadline (killed and reaped when it passes); the test budget
// is above it plus cleanup. A test takes about a second on an idle machine.
setDefaultTimeout(90_000);

const ref = (sessionId: string) => ({
  sessionId,
  name: "eng:A-1",
  runtime: "fake",
  handle: sessionId,
});

// The tests run at once, and the end of one removes the plain temp dirs of all of them:
// each repo lives in a dir kept until the file ends.
const own = () => lastingTempDir("devd-done-", () => {});

const DEPRECATED = 'devd done --blocked is deprecated; use devd stuck "<reason>"\n';
const GREET = "export const greet = (name: string) => 'hello, ' + name;\n";

const WorktreeList = z.object({
  worktrees: z.array(
    z.object({
      card: z.string(),
      machine: z.string(),
      state: z.string(),
      age_ms: z.number(),
      uncommitted: z.number().nullable(),
      unmerged_commits: z.number().nullable(),
    }),
  ),
});

describe.concurrent("devd done", () => {
  test("a card with no merge time is refused and nothing changes", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    writeFileSync(join(t.worktree("A-1"), "notes.txt"), "work in progress\n");
    const trackerCalls = t.tracker.calls.length;
    const events = t.db((s) => s.listEvents());
    const head = await t.repo.git(["rev-parse", "refs/heads/devd/A-1"]);

    const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"));
    expect(res.code).toBe(1);
    expect(res.err).toContain("refused");
    expect(res.err).toContain("devd ship");

    expect(t.tracker.calls.length).toBe(trackerCalls);
    expect(t.tracker.cards.get("A-1")?.state.name).toBe("In Progress");
    expect(t.db((s) => s.listEvents())).toEqual(events);
    expect(readFileSync(join(t.worktree("A-1"), "notes.txt"), "utf8")).toBe("work in progress\n");
    expect(await t.repo.git(["rev-parse", "refs/heads/devd/A-1"])).toBe(head);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "running", exit_reason: null });
    expect(t.runner.stops).toEqual([]);
    expect(t.db((s) => s.listWorktrees()).map((w) => w.card_id)).toEqual(["A-1"]);
  });

  test("after devd ship merged: card.done, exit reason done, one stop, worktree and branch removed from the main checkout; a second call changes nothing", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.shipMerged("A-1");
    expect(t.db((s) => s.listCards()[0]?.merge_time)).not.toBeNull();
    t.gitCalls.length = 0;

    const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"));
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(res.out).toContain("done A-1");

    const done = t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.done");
    expect(done.map((e) => e.data)).toEqual([{ card: "A-1", session: ID1 }]);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(t.runner.stops).toEqual([ID1]);
    expect(existsSync(t.worktree("A-1"))).toBe(false);
    expect(await t.hasBranch("devd/A-1")).toBe(false);
    expect(await t.repo.git(["worktree", "list", "--porcelain"])).not.toContain("A-1");
    expect(t.db((s) => s.listWorktrees())).toEqual([]);
    // Git ran only from the main checkout, never from inside the worktree.
    expect(t.gitCalls.length).toBeGreaterThan(0);
    expect(new Set(t.gitCalls.map((c) => c.cwd))).toEqual(new Set([t.repo.dir]));

    const events = t.db((s) => s.listEvents());
    t.gitCalls.length = 0;
    const again = await t.cli(["done", "--card", "A-1"]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("already done");
    expect(t.db((s) => s.listEvents())).toEqual(events);
    expect(t.runner.stops).toEqual([ID1]);
    expect(t.gitCalls).toEqual([]);
  });

  test("--blocked appends card.blocked with the reason, stops the session and keeps the worktree, branch and change; the list shows blocked", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    writeFileSync(join(t.worktree("A-1"), "src/greet.ts"), `${GREET}// half done\n`);
    const head = await t.repo.git(["rev-parse", "refs/heads/devd/A-1"]);

    const res = await t.cli(
      ["done", "--card", "A-1", "--blocked", "which greeting does the TL want?"],
      t.worktree("A-1"),
    );
    expect(res).toMatchObject({ code: 0, err: DEPRECATED });

    const blocked = t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.blocked");
    expect(blocked.map((e) => e.data)).toEqual([
      { card: "A-1", session: ID1, reason: "which greeting does the TL want?" },
    ]);
    expect(t.db((s) => s.cardEvents("A-1")).some((e) => e.kind === "card.done")).toBe(false);
    expect(t.runner.stops).toEqual([ID1]);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({
      status: "gone",
      exit_reason: "blocked",
      project: "p1",
    });
    expect(t.db((s) => s.messagesOf(["tl:p1"])).map((m) => [m.from_addr, m.type, m.text])).toEqual([
      ["devd", "message", "A-1 ended (blocked: which greeting does the TL want?)"],
    ]);
    expect(readFileSync(join(t.worktree("A-1"), "src/greet.ts"), "utf8")).toBe(
      `${GREET}// half done\n`,
    );
    expect(await t.repo.git(["-C", t.worktree("A-1"), "status", "--porcelain"])).toBe(
      "M src/greet.ts",
    );
    expect(await t.repo.git(["rev-parse", "refs/heads/devd/A-1"])).toBe(head);

    const list = await t.cli(["worktree", "list", "--json"]);
    expect(list.code).toBe(0);
    expect(WorktreeList.parse(JSON.parse(list.out)).worktrees).toMatchObject([
      { card: "A-1", machine: "hq", state: "blocked", uncommitted: 1, unmerged_commits: 1 },
    ]);
  });

  test("a stop that fails leaves the session live and the worktree in place; the next call stops it before it removes anything", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.shipMerged("A-1");
    t.runner.failingStops = 1;

    const failed = await t.cli(["done", "--card", "A-1"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("did not stop");
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "running", exit_reason: null });
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);

    const retried = await t.cli(["done", "--card", "A-1"]);
    expect(retried).toMatchObject({ code: 0, err: "" });
    expect(t.runner.stops).toEqual([ID1, ID1]);
    expect(await t.runner.status(ref(ID1))).toEqual({ ok: true, value: "stopped" });
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(existsSync(t.worktree("A-1"))).toBe(false);
    expect(await t.hasBranch("devd/A-1")).toBe(false);
  });

  test("--blocked with a stop that fails leaves the session live; the next call stops it", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    t.runner.failingStops = 1;

    const failed = await t.cli(["done", "--card", "A-1", "--blocked", "need the API spec"]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("did not stop");
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "running", exit_reason: null });

    const retried = await t.cli(["done", "--card", "A-1", "--blocked", "need the API spec"]);
    expect(retried).toMatchObject({ code: 0, err: DEPRECATED });
    expect(t.runner.stops).toEqual([ID1, ID1]);
    expect(await t.runner.status(ref(ID1))).toEqual({ ok: true, value: "stopped" });
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({
      status: "gone",
      exit_reason: "blocked",
    });
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
  });

  test("a killed Engineer's card done --blocked: the attempt ended first, so the worktree lists as ended", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    t.runner.kill(ID1);
    // No devd sessions in between: the row still says running.
    expect(t.db((s) => s.getSession(ID1))?.status).toBe("running");

    const res = await t.cli(["done", "--card", "A-1", "--blocked", "need the API spec"]);
    expect(res.code).toBe(0);
    const list = await t.cli(["worktree", "list", "--json"]);
    expect(WorktreeList.parse(JSON.parse(list.out)).worktrees).toMatchObject([
      { card: "A-1", state: "ended" },
    ]);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: null });
    expect(t.runner.stops).toEqual([]);
  });

  test("bad usage exits 2 and changes nothing", async () => {
    const t = await engineerRepo({}, own());
    const before = t.db((s) => s.listEvents());
    for (const argv of [
      ["done"],
      ["done", "--card", "not-a-card"],
      ["done", "--card", "A-1", "--blocked", ""],
    ]) {
      const res = await t.cli(argv);
      expect(res.code).toBe(2);
      expect(res.err).toContain("usage: devd done --card <id>");
    }
    expect(t.db((s) => s.listEvents())).toEqual(before);
  });
});

/** The environment of a devd call made inside the card's Engineer session. */
const INSIDE = {
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: ID1,
  DEVD_ROLE: "engineer",
  DEVD_CARD: "A-1",
};

describe.concurrent("devd done inside the Engineer's session: the handoff", () => {
  test("a continuation nobody handed off changes nothing; the old --continue flag is gone", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    const events = t.db((s) => s.listEvents());

    const flag = await t.cli(["done", "--card", "A-1", "--continue"]);
    expect(flag.code).toBe(2);
    const forged = await t.cli(["done-handoff", "00000000-0000-4000-8000-00000000abcd"]);
    expect(forged.code).toBe(1);
    expect(forged.err).toContain("no such handoff");

    expect(t.runner.stops).toEqual([]);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "running", exit_reason: null });
    expect(t.db((s) => s.listEvents())).toEqual(events);
    expect(existsSync(t.worktree("A-1"))).toBe(true);
  });

  test("a handoff is used once, never from inside the session, and stops before it removes", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.shipMerged("A-1");

    const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"), INSIDE);
    // The fake runner queues the detached call; nothing runs it during the wait.
    expect(res.code).toBe(1);
    expect(res.err).toContain("the stop is not confirmed after 20 s");
    expect(t.runner.stops).toEqual([]);
    expect(t.runner.detached).toHaveLength(1);
    const [name, id] = t.runner.detached[0] ?? [];
    expect(name).toBe("done-handoff");

    const inside = await t.cli(["done-handoff", id ?? ""], t.worktree("A-1"), INSIDE);
    expect(inside.code).toBe(1);
    expect(inside.err).toContain("inside");
    expect(t.runner.stops).toEqual([]);

    await t.runner.drain();
    expect(t.runner.calls.at(-1)).toMatchObject({ argv: ["done-handoff", id], code: 0 });
    expect(t.runner.stops).toEqual([ID1]);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
    expect(existsSync(t.worktree("A-1"))).toBe(false);
    expect(await t.hasBranch("devd/A-1")).toBe(false);

    const again = await t.cli(["done-handoff", id ?? ""]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("already used");
  });

  test("a continuation that arrives after the session was resumed is refused and leaves the new attempt running", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    const res = await t.cli(
      ["done", "--card", "A-1", "--blocked", "need the API spec"],
      t.worktree("A-1"),
      INSIDE,
    );
    expect(res.code).toBe(1);
    expect(t.runner.detached).toHaveLength(1);
    expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
    expect((await t.cli(["resume", "eng:A-1"])).code).toBe(0);
    expect(t.runner.stops).toEqual([ID1]);

    await t.runner.drain();
    const late = t.runner.calls.at(-1);
    expect(late?.argv[0]).toBe("done-handoff");
    expect(late?.code).toBe(1);
    expect(late?.err).toContain("resumed");
    expect(t.runner.stops).toEqual([ID1]);
    expect(await t.runner.status(ref(ID1))).toEqual({ ok: true, value: "running" });
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "running" });
  });

  test("--blocked after a success form whose handoff failed keeps the worktree and branch", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.shipMerged("A-1");
    t.runner.failingDetaches = 1;

    const done = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"), INSIDE);
    expect(done.code).toBe(1);
    expect(t.db((s) => s.cardEvents("A-1")).map((e) => e.kind)).toContain("card.done");

    const blocked = await t.cli(
      ["done", "--card", "A-1", "--blocked", "the merge broke the build"],
      t.worktree("A-1"),
      INSIDE,
    );
    expect(blocked.code).toBe(1);
    await t.runner.drain();
    expect(t.runner.calls.at(-1)).toMatchObject({ code: 0 });
    expect(t.runner.stops).toEqual([ID1]);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({
      status: "gone",
      exit_reason: "blocked",
    });
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
  });

  test("a done handoff queued before the Engineer was replaced is refused, and the replacement's worktree, branch and change stay", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.shipMerged("A-1");
    const done = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"), INSIDE);
    expect(done.code).toBe(1);
    expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
    writeFileSync(join(t.worktree("A-1"), "notes.txt"), "the replacement's work\n");
    const head = await t.repo.git(["rev-parse", "refs/heads/devd/A-1"]);

    // Spawn refuses a landed card, so the landing is cleared to replace the Engineer; the
    // merged card shows as Done in the tracker, which --allow-done lets through.
    const db = new Database(t.dbPath);
    db.run("UPDATE cards SET merge_time = NULL WHERE card_id = 'A-1'");
    db.close();
    const spawned = await t.cli([
      "spawn",
      "engineer",
      "--card",
      "A-1",
      "--override",
      "--reason",
      "replacement fixture",
    ]);
    expect(spawned.code).toBe(0);
    // Plays the queued handoff, then the replacement's start.
    await t.runner.drain();
    const late = t.runner.calls.find((c) => c.argv[0] === "done-handoff");
    expect(late?.code).toBe(1);
    expect(late?.err).toContain("stale");

    expect(readFileSync(join(t.worktree("A-1"), "notes.txt"), "utf8")).toBe(
      "the replacement's work\n",
    );
    expect(await t.repo.git(["rev-parse", "refs/heads/devd/A-1"])).toBe(head);
    expect(await t.repo.git(["worktree", "list", "--porcelain"])).toContain(t.worktree("A-1"));
    expect(t.db((s) => s.listWorktrees()).map((w) => w.card_id)).toEqual(["A-1"]);
    expect(t.runner.stops).toEqual([ID1]);
    expect(t.db((s) => s.getSession(ID2))).toMatchObject({ status: "running" });
  });

  test("a done handoff superseded by a later --blocked is refused, and the worktree, branch and change stay", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
    await t.shipMerged("A-1");
    writeFileSync(join(t.worktree("A-1"), "notes.txt"), "keep this\n");
    const head = await t.repo.git(["rev-parse", "refs/heads/devd/A-1"]);
    const done = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"), INSIDE);
    expect(done.code).toBe(1);

    const blocked = await t.cli(["done", "--card", "A-1", "--blocked", "the merge broke prod"]);
    expect(blocked.code).toBe(0);
    await t.runner.drain();
    const late = t.runner.calls.find((c) => c.argv[0] === "done-handoff");
    expect(late?.code).toBe(1);
    expect(late?.err).toContain("superseded");

    expect(readFileSync(join(t.worktree("A-1"), "notes.txt"), "utf8")).toBe("keep this\n");
    expect(await t.repo.git(["rev-parse", "refs/heads/devd/A-1"])).toBe(head);
    expect(await t.repo.git(["worktree", "list", "--porcelain"])).toContain(t.worktree("A-1"));
    expect(t.db((s) => s.listWorktrees()).map((w) => w.card_id)).toEqual(["A-1"]);
    expect(t.runner.stops).toEqual([ID1]);
  });
});

// Each test runs setup plus two sequential git children with a 60 s deadline each.
const BUDGET = 300_000;
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const zeroUsage = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
const NO_VERDICT = (sha: string) =>
  `card A-1 has no PASS post-merge verdict for landed commit ${sha.slice(0, 12)}; the verifier reports it when the landed environment shows the commit`;

type T = Awaited<ReturnType<typeof engineerRepo>>;

async function directCard(sha = SHA): Promise<T> {
  const t = await engineerRepo({}, own());
  await t.spawn("A-1");
  await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
  await t.shipMerged("A-1");
  t.db((s) => s.recordLanding(CardId.parse("A-1"), sha));
  return t;
}

const verdict = (t: T, sha: string, v: "PASS" | "FAIL", criteria: string) =>
  t.db((s) =>
    s.recordPmvVerdict(
      { card_id: CardId.parse("A-1"), commit_sha: sha, verdict: v, criteria },
      zeroUsage,
    ),
  );

/**
 * A landed card whose check does not hold yet: the session ends and the worktree goes, since
 * the check runs only after the Engineer stops, but no `card.done` is recorded. `err` is the
 * reason the card stays open.
 */
async function held(t: T) {
  const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"));
  expect(res.code).toBe(0);
  expect(t.db((s) => s.cardEvents("A-1")).map((e) => e.kind)).not.toContain("card.done");
  expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
  expect(existsSync(t.worktree("A-1"))).toBe(true);
  const prefix = "card A-1 stays open until its post-merge check passes: ";
  const line = `${res.out}\n${res.err}`.split("\n").find((l) => l.includes(prefix)) ?? "";
  return { ...res, err: line.slice(line.indexOf(prefix) + prefix.length) };
}

/** A failure a worker can fix: done is refused, nothing is recorded and the session stays. */
async function refused(t: T) {
  const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"));
  expect(res.code).toBe(1);
  const kinds = t.db((s) => s.cardEvents("A-1")).map((e) => e.kind);
  expect(kinds).not.toContain("card.done");
  expect(kinds).not.toContain("card.held");
  expect(existsSync(t.worktree("A-1"))).toBe(true);
  return `${res.out}\n${res.err}`;
}

describe.concurrent("devd done and the post-merge verdict", () => {
  test(
    "inside the session, a landing with no verdict hands off the stop and records no done",
    async () => {
      const t = await directCard();
      const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"), INSIDE);
      expect(res.code).toBe(1);
      expect(t.runner.detached).toHaveLength(1);
      await t.runner.drain();
      const last = t.runner.calls.at(-1);
      expect([last?.argv[0], last?.code, last?.err]).toEqual(["done-handoff", 0, ""]);
      expect(t.runner.stops).toEqual([ID1]);
      expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
      expect(existsSync(t.worktree("A-1"))).toBe(true);
      const kinds = t.db((s) => s.cardEvents("A-1")).map((e) => e.kind);
      expect(kinds).toContain("card.held");
      expect(kinds).not.toContain("card.done");
    },
    BUDGET,
  );

  test(
    "a direct landing with no verdict keeps the card open",
    async () => {
      const t = await directCard();
      const res = await held(t);
      expect(res.err).toBe(NO_VERDICT(SHA));
    },
    BUDGET,
  );

  test(
    "a PASS verdict for the landed commit lets done finish",
    async () => {
      const t = await directCard();
      verdict(t, SHA, "PASS", JSON.stringify([{ n: 1, verdict: "PASS", evidence: "x" }]));
      const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"));
      expect(res.code).toBe(0);
      expect(res.out).toContain("done A-1");
      expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
      expect(existsSync(t.worktree("A-1"))).toBe(false);
      expect(await t.hasBranch("devd/A-1")).toBe(false);
    },
    BUDGET,
  );

  test(
    "a FAIL verdict names the failed criteria",
    async () => {
      const t = await directCard();
      verdict(
        t,
        SHA,
        "FAIL",
        JSON.stringify([
          { n: 1, verdict: "PASS", evidence: "x" },
          { n: 2, verdict: "FAIL", evidence: "y" },
          { n: 3, verdict: "FAIL", evidence: "z" },
        ]),
      );
      const text = await refused(t);
      expect(text).toContain("open failures at criteria 2, 3");
      expect(text).toContain('devd stuck "<why>"');
      expect(text).not.toContain("criteria 1");
    },
    BUDGET,
  );

  const FAIL34 = JSON.stringify([
    { n: 1, verdict: "PASS", evidence: "x" },
    { n: 3, verdict: "FAIL", evidence: "no environment is configured" },
    { n: 4, verdict: "FAIL", evidence: "needs credentials" },
  ]);
  const waive = (t: T, commit: string, criterion: number) =>
    t.db((s) =>
      s.appendEvent("pmv.waived", {
        card: "A-1",
        commit,
        criterion,
        reason: "no environment exists",
        by: "owner",
      }),
    );

  test(
    "a waiver for one of two failed criteria keeps the card open for the other one",
    async () => {
      const t = await directCard();
      verdict(t, SHA, "FAIL", FAIL34);
      waive(t, SHA, 3);
      const text = await refused(t);
      expect(text).toContain("open failures at criteria 4");
      expect(text).not.toContain("3");
    },
    BUDGET,
  );

  test(
    "a waiver of every failed criterion lets done finish, and a waiver of another commit does not count",
    async () => {
      const t = await directCard();
      verdict(t, SHA, "FAIL", FAIL34);
      waive(t, SHA, 3);
      waive(t, OTHER, 4);
      expect(await refused(t)).toContain("open failures at criteria 4");
      waive(t, SHA, 4);
      const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"));
      expect(res.code).toBe(0);
      expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "done" });
    },
    BUDGET,
  );

  test(
    "a waiver does not make an unreadable criteria list pass",
    async () => {
      const t = await directCard();
      verdict(t, SHA, "FAIL", "not json");
      waive(t, SHA, 3);
      expect((await held(t)).err).toContain("criteria unreadable");
    },
    BUDGET,
  );

  for (const criteria of [
    "not json",
    "{}",
    "[]",
    "[null]",
    '[{"verdict":"FAIL"}]',
    '[{"n":"2","verdict":"FAIL"}]',
    '[{"n":2}]',
    '[{"n":1,"verdict":"PASS"}]',
  ]) {
    test(
      `a FAIL verdict with unreadable criteria ${criteria} keeps the card open`,
      async () => {
        const t = await directCard();
        verdict(t, SHA, "FAIL", criteria);
        const res = await held(t);
        expect(res.err).toContain("criteria unreadable");
      },
      BUDGET,
    );
  }

  test(
    "a verdict stored for another commit does not count",
    async () => {
      const t = await directCard();
      verdict(t, OTHER, "PASS", "[]");
      expect((await held(t)).err).toBe(NO_VERDICT(SHA));
    },
    BUDGET,
  );

  test(
    "a PASS for a replaced landing commit does not count",
    async () => {
      const u = await directCard();
      verdict(u, SHA, "PASS", "[]");
      u.db((s) => s.recordLanding(CardId.parse("A-1"), OTHER));
      expect((await held(u)).err).toBe(NO_VERDICT(OTHER));
    },
    BUDGET,
  );

  test(
    "a pull-request merge records a landing, and done rests on the merge and its checks",
    async () => {
      const t = await engineerRepo({}, own());
      await t.spawn("A-1");
      await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
      await t.shipMerged("A-1", { pmv: false });
      const sha = t.db((s) => s.landingCommit(CardId.parse("A-1")));
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      // The ship read the checks of the merged head and the repo has no environment: no verdict is needed.
      expect(t.db((s) => s.getPmvVerdict("A-1", sha ?? ""))).toBeNull();
      expect((await t.cli(["done", "--card", "A-1"], t.worktree("A-1"))).code).toBe(0);
      expect(t.db((s) => s.cardEvents("A-1")).map((e) => e.kind)).toContain("card.done");
    },
    BUDGET,
  );

  test(
    "a card that merged with no landing row (landed before) still finishes",
    async () => {
      const t = await engineerRepo({}, own());
      await t.spawn("A-1");
      await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
      await t.shipMerged("A-1", { pmv: false });
      const raw = new Database(t.dbPath);
      raw.run("DELETE FROM ship_landings");
      raw.close();
      expect((await t.cli(["done", "--card", "A-1"], t.worktree("A-1"))).code).toBe(0);
    },
    BUDGET,
  );

  test(
    "--blocked is never refused",
    async () => {
      for (const fail of [false, true]) {
        const t = await directCard();
        if (fail) verdict(t, SHA, "FAIL", "[]");
        const res = await t.cli(["done", "--card", "A-1", "--blocked", "why"], t.worktree("A-1"));
        expect(res.code).toBe(0);
        expect(res.out.startsWith("blocked A-1")).toBe(true);
        const blocked = t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.blocked");
        expect(blocked.map((e) => e.data)).toMatchObject([{ reason: "why" }]);
        expect(existsSync(t.worktree("A-1"))).toBe(true);
      }
    },
    BUDGET,
  );

  test(
    "a card with a card.done event is not refused again",
    async () => {
      const t = await directCard();
      t.db((s) => s.appendEvent("card.done", { card: "A-1", session: ID1 }));
      const res = await t.cli(["done", "--card", "A-1"], t.worktree("A-1"));
      expect(res.code).toBe(0);
      const done = t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.done");
      expect(done).toHaveLength(1);
    },
    BUDGET,
  );
});
