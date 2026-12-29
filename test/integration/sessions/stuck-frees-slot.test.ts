import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_REVIEW_CAP_REACHED } from "../../../src/cli/deps.ts";
import { CardId } from "../../../src/core/ids.ts";
import { engineerRepo, ID1, ID2 } from "../../helpers/engineer-repo.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const INSIDE = {
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_SESSION_ID: ID1,
  DEVD_ROLE: "engineer",
  DEVD_CARD: "A-1",
};
const NEXT =
  "run devd stuck once and end your turn; do not run devd review again until the cap is raised";

// The prompt wraps its lines; the rule is read as one run of words.
const PROMPT = readFileSync(join(REPO_ROOT, "roles", "engineer.md"), "utf8").replace(/\s+/g, " ");
const ANYWAY_RULE = "if `devd stuck` fails, end the turn anyway";
const STUCK_RULE =
  /refuses with `cap-reached`, run `devd stuck "<[^>]+>"[^`]*` once, then end the turn;/;

type Repo = Awaited<ReturnType<typeof engineerRepo>>;

/** Engineer A on a card whose nine fix rounds are used, and a stop that kills its tmux server. */
async function atCap() {
  const t = await engineerRepo(
    {},
    lastingTempDir("devd-stuck-slot-", () => {}),
  );
  t.env.DEVD_BOX_MAX_CHILDREN = "1";
  await t.spawn("A-1");
  await t.commit("A-1", "a.txt", "a\n", "Add a file");
  await t.verify("A-1");
  const key = await t.repo.key(t.worktree("A-1"));
  t.db((s) => {
    for (let round = 1; round <= 9; round++) {
      s.recordReviewVerdict({
        card_id: CardId.parse("A-1"),
        base_commit: key.base,
        head_tree: key.tree,
        round,
        verdict: "FAIL",
        findings: "[]",
        rebase_review: false,
      });
    }
  });
  // The real stop ends the session's tmux server, which is what frees its ledger entry.
  const stop = t.runner.stop.bind(t.runner);
  t.runner.stop = async (session) => {
    const res = await stop(session);
    if (res.ok) t.box.ports.alive.delete(t.box.ports.servers.get(session.sessionId) ?? -1);
    return res;
  };
  return t;
}

/** An Engineer that does what roles/engineer.md says on a cap-reached refusal. */
async function scriptedTurn(t: Repo) {
  const calls: string[] = [];
  const devd = async (argv: string[]) => {
    calls.push(argv[0] ?? "");
    return t.cli(argv, t.worktree("A-1"), INSIDE);
  };
  let ended = false;
  let stuck: Awaited<ReturnType<typeof devd>> | null = null;
  const review = await devd(["review", "--card", "A-1"]);
  if (review.code === EXIT_REVIEW_CAP_REACHED && STUCK_RULE.test(PROMPT)) {
    stuck = await devd([
      "stuck",
      "review cap reached; need a raise",
      "--cause",
      "c",
      "--tried",
      "t",
    ]);
    // Without the prompt's "end anyway" rule, a failed stuck would be tried again.
    while (stuck.code !== 0 && !PROMPT.includes(ANYWAY_RULE) && calls.length < 6) {
      stuck = await devd([
        "stuck",
        "review cap reached; need a raise",
        "--cause",
        "c",
        "--tried",
        "t",
      ]);
    }
    ended = true;
  }
  return { calls, review, stuck, ended };
}

describe("an Engineer at the review cap", () => {
  test("the prompt text gives one stuck call, then the turn ends with no further review", async () => {
    const t = await atCap();
    const { calls, review, ended } = await scriptedTurn(t);
    expect(review.out.split("\n")[0]).toBe(`refused cap-reached: ${NEXT}`);
    expect(calls).toEqual(["review", "stuck"]);
    expect(ended).toBe(true);
    expect(t.reviewer.prompts).toEqual([]);
    expect(t.db((s) => s.cardEvents("A-1")).filter((e) => e.kind === "card.blocked")).toHaveLength(
      1,
    );
  });

  test("when devd stuck fails, the same: one stuck call, the turn ends, no further review", async () => {
    const t = await atCap();
    t.runner.failingStops = 1;
    const { calls, stuck, ended } = await scriptedTurn(t);
    expect(calls).toEqual(["review", "stuck"]);
    expect(stuck?.code).toBe(1);
    expect(ended).toBe(true);
    expect(t.reviewer.prompts).toEqual([]);
  });

  test("devd stuck frees A's slot for the next Engineer on the same machine", async () => {
    const t = await atCap();
    const slotFiles = () => readdirSync(join(t.box.dir, "slots"));
    const a = t.db((s) => s.getSession(ID1));
    const heldByA = slotFiles();
    expect(heldByA).toHaveLength(1);

    // The machine is full: B cannot start while A holds the slot.
    const full = await t.cli(["spawn", "engineer", "--card", "A-2"]);
    expect(full.code).toBe(1);
    expect(full.err).toContain("refused box-full");

    await scriptedTurn(t);
    await t.runner.drain();
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({
      status: "gone",
      exit_reason: "blocked",
    });

    await t.spawn("A-2");
    const b = t.db((s) => s.getSession(ID2));
    expect(b).toMatchObject({ status: "running", card_id: "A-2" });
    expect(b?.machine).toBe(a?.machine);
    // The ledger holds one entry, B's: A's entry is gone and the cap of 1 is the same slot.
    const heldByB = slotFiles();
    expect(heldByB).toHaveLength(1);
    expect(heldByB[0]).toStartWith("eng:A-2.");
    expect(heldByB).not.toContain(heldByA[0]);
  });
});
