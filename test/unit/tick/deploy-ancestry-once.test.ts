/**
 * The deploy step asks git which commits a deploy head holds once per head, not once per card:
 * `classifyCards` (through `dueDecision`) makes one `rev-list` call and no `merge-base` call, and
 * sorts the cards as the per-card `descends` answers do. The real repository case is in
 * test/integration/tick/deploy-ancestry-real-git.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import * as tickCli from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { dueDecision } from "../../../src/tick/deploy-run.ts";
import type { TickSeams } from "../../../src/tick/types.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const POST_DEPLOY =
  "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: live\n";

/**
 * The seams of a production wiring over `git`. `reachable` is there when the code has it;
 * `perCard` leaves it out, so each card is asked by its own `descends` call.
 */
function ancestrySeams(git: GitRunner, perCard: boolean): Partial<TickSeams> {
  const reachable = "hqReachable" in tickCli ? tickCli.hqReachable(git) : undefined;
  return {
    commitsAfter: async () => 1,
    descends: tickCli.hqDescends(git),
    ...(perCard || reachable === undefined ? {} : { reachable }),
  };
}

/** A store with one landed card per commit, and a successful deploy result for each `deployed`. */
function ancestryStore(repo: string, commits: readonly string[], deployed: readonly string[]) {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock());
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  commits.forEach((commit, i) => {
    const id = `C-${i + 1}`;
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "t",
      description: POST_DEPLOY,
      saved_at: 1,
    });
    store.finishLanding({
      card_id: CardId.parse(id),
      commit,
      repo,
      merge_time: 50,
      card_class: "1-3",
      connection: "c",
    });
  });
  for (const commit of deployed)
    store.appendEvent("deploy.result", { project: "p", commit, exit: 0 });
  return store;
}

const N = 60;
const sha = (n: number) => String(n).padStart(40, "0");
const HEAD = sha(N);
const SIDE = sha(900);
const UNKNOWN = sha(777);

type Fake = { git: GitRunner; calls: string[][]; count: (cmd: string) => number };

/** A model of a repo: commits 1..N in a line, SIDE apart from it. `failList` makes ancestry fail. */
function fakeGit(opts: { failList?: boolean } = {}): Fake {
  const calls: string[][] = [];
  const pos = (id: string) => Number(id.replace(/^0+/, "") || 0);
  const inLine = (id: string) => /^0+\d+$/.test(id) && pos(id) >= 1 && pos(id) <= N && id !== SIDE;
  const done = (exitCode: number, stdout = "", stderr = "") => ok({ exitCode, stdout, stderr });
  const bad = () => done(128, "", "fatal: bad object");
  const upTo = (at: string) => Array.from({ length: pos(at) }, (_, i) => sha(i + 1));
  const answers: Record<string, (rest: string[]) => ReturnType<typeof done>> = {
    fetch: () => done(0),
    "rev-parse": (r) => {
      const id = String(r.at(-1)).replace("^{commit}", "");
      return done(inLine(id) || id === SIDE ? 0 : 1);
    },
    "rev-list": (r) => (opts.failList ? bad() : done(0, `${upTo(String(r.at(-1))).join("\n")}\n`)),
    "merge-base": (r) => {
      const [commit = "", at = ""] = r.slice(-2);
      if (opts.failList) return bad();
      return done(commit === at || (inLine(commit) && pos(commit) <= pos(at)) ? 0 : 1);
    },
  };
  const git: GitRunner = async (req) => {
    calls.push([...req.args]);
    const [cmd = "", ...rest] = req.args;
    return (answers[cmd] ?? (() => done(1)))(rest);
  };
  return { git, calls, count: (cmd) => calls.filter((c) => c[0] === cmd).length };
}

const decide = (store: Store, repo: string, seams: Partial<TickSeams>) =>
  dueDecision({ store, seams }, "p", { repo, afterCommits: 1000 }, HEAD);

describe("deploy ancestry once per head", () => {
  test("N cards under one head: 1 rev-list, 0 merge-base, the lists of the per-card answers", async () => {
    const repo = tempDir();
    const commits = Array.from({ length: N }, (_, i) => sha(i + 1));
    const deployed = [sha(10), sha(30)];
    const store = ancestryStore(repo, commits, deployed);
    const per = fakeGit();
    const expected = await decide(store, repo, ancestrySeams(per.git, true));
    expect(per.count("merge-base")).toBeGreaterThanOrEqual(N);
    const fake = fakeGit();
    const got = await decide(store, repo, ancestrySeams(fake.git, false));
    // One read of the head, one of each deployed commit; no per-card call.
    expect(fake.count("rev-list")).toBe(1 + deployed.length);
    // Every git call is one of those: a known head needs no other call.
    expect(fake.calls).toHaveLength(1 + deployed.length);
    expect(fake.calls.filter((c) => c[0] === "rev-list" && c.at(-1) === HEAD)).toHaveLength(1);
    expect(fake.count("merge-base")).toBe(0);
    expect(got.waiting).toEqual(expected.waiting);
    expect(got.notWaiting).toEqual(expected.notWaiting);
    expect(got.waiting.length).toBeGreaterThan(0);
    expect(got.notWaiting.length).toBeGreaterThan(0);
  });

  test("a side commit, an unknown commit and a failed git call give the per-card answers", async () => {
    const repo = tempDir();
    const store = ancestryStore(repo, [sha(1), SIDE, UNKNOWN, sha(2)], [sha(1)]);
    const per = fakeGit();
    const expected = await decide(store, repo, ancestrySeams(per.git, true));
    const fake = fakeGit();
    const got = await decide(store, repo, ancestrySeams(fake.git, false));
    expect(fake.count("merge-base")).toBe(0);
    expect(got.waiting).toEqual(expected.waiting);
    expect(got.notWaiting).toEqual(expected.notWaiting);
    // The side and the unknown commit are not under the head: they are in neither list.
    const listed = [...got.waiting, ...got.notWaiting.map((n) => n.card)];
    expect(listed.sort()).toEqual(["C-1", "C-4"]);

    const perGit = fakeGit({ failList: true });
    const perFail = await decide(store, repo, ancestrySeams(perGit.git, true)).catch((e) => e);
    const badSet = fakeGit({ failList: true });
    const gotFail = await decide(store, repo, ancestrySeams(badSet.git, false)).catch((e) => e);
    expect(perFail).toBeInstanceOf(Error);
    expect(gotFail).toBeInstanceOf(Error);
    expect(badSet.count("merge-base")).toBe(0);
  });
});
