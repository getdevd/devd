/**
 * The production ancestry adapter and `dueDecision` over a real git repository of 55 commits:
 * cards on ancestors, on a side branch and on an unknown commit are sorted right, and the git
 * runner sees one `rev-list` call for the head and no `merge-base` call.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import * as tickCli from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { dueDecision } from "../../../src/tick/deploy-run.ts";
import type { TickSeams } from "../../../src/tick/types.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { gitIn, gitRunnerIn } from "../../helpers/git-in.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

const POST_DEPLOY =
  "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: live\n";

/** The seams of a production wiring over `git`. */
function ancestrySeams(git: GitRunner): Partial<TickSeams> {
  return {
    commitsAfter: async () => 1,
    descends: tickCli.hqDescends(git),
    reachable: tickCli.hqReachable(git),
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

test("ancestors, a side branch and an unknown commit sort right with one rev-list", async () => {
  const repo = tempDir();
  await gitIn(repo, "init", "-q", "-b", "main");
  const main: string[] = [];
  for (let i = 0; i < 55; i++) {
    await gitIn(repo, "commit", "-q", "--allow-empty", "-m", `c${i}`);
    main.push(await gitIn(repo, "rev-parse", "HEAD"));
  }
  await gitIn(repo, "checkout", "-q", "-b", "side", main[10] ?? "");
  await gitIn(repo, "commit", "-q", "--allow-empty", "-m", "side");
  const side = await gitIn(repo, "rev-parse", "HEAD");
  await gitIn(repo, "checkout", "-q", "main");
  const head = main.at(-1) ?? "";
  const unknown = "f".repeat(40);
  const store = ancestryStore(
    repo,
    [main[0] ?? "", main[20] ?? "", head, side, unknown],
    [main[20] ?? ""],
  );
  const calls: string[][] = [];
  const counting: GitRunner = (req) => {
    calls.push([...req.args]);
    return gitRunnerIn(req);
  };
  const seams = ancestrySeams(counting);
  const got = await dueDecision({ store, seams }, "p", { repo, afterCommits: 1000 }, head);
  expect(calls.filter((c) => c[0] === "rev-list" && c.at(-1) === head)).toHaveLength(1);
  expect(calls.filter((c) => c[0] === "merge-base")).toHaveLength(0);
  // The head and the one deployed commit are the only git calls.
  expect(calls).toHaveLength(2);
  // C-1 and C-2 are held by the deployed commit; C-3 is the head; the side and unknown are out.
  const byCard = Object.fromEntries(got.notWaiting.map((n) => [n.card, n.reason]));
  expect(byCard).toEqual({ "C-1": "deployed", "C-2": "deployed" });
  expect(got.waiting).toEqual(["C-3"]);
});
