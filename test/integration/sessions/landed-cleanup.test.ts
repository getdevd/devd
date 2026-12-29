import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The tests run at once, and the end of one removes the plain temp dirs of all of them:
// each test's dirs are kept until the file ends.
const own = () => lastingTempDir("devd-landed-", () => {});

setDefaultTimeout(90_000);

const GREET = "export const greet = (name: string) => 'hello, ' + name;\n";

/**
 * Ship merges on the host, so put the cards' commits on the default branch. As ship does, each
 * branch is first brought up to the default branch, and the commit that lands it is recorded.
 * Then the card is closed in the tracker cache.
 */
async function onDefaultBranch(t: Awaited<ReturnType<typeof engineerRepo>>, cards: string[]) {
  for (const card of cards) {
    await t.repo.git(["-C", t.worktree(card), "rebase", "-q", "refs/heads/main"]);
    // The rebase rewrote the branch: the remote copy is brought to it, as a force push by the card would.
    await t.repo.git(["push", "-q", "--force", "origin", `devd/${card}`]);
    await t.repo.git(["merge", "--no-ff", "-m", `Merge ${card}`, `devd/${card}`]);
    const landing = (await t.repo.git(["rev-parse", "HEAD"])).trim();
    t.db((s) => s.recordLanding(CardId.parse(card), landing));
    // The card is closed: the sweep removes only the worktrees of a Done or Canceled card.
    t.db((s) =>
      s.upsertTrackerCard({
        connection: s.trackerCardRow(card)?.connection ?? "c",
        linear_id: LinearId.parse(card),
        title: "t",
        state_id: "s",
        state_name: "Done",
        url: "",
        refreshed_at: 1,
      }),
    );
  }
  await t.repo.git(["update-ref", "refs/remotes/origin/main", "refs/heads/main"]);
}

async function landed() {
  const t = await engineerRepo({}, own());
  await t.spawn("A-1");
  await t.commit("A-1", "src/greet.ts", GREET, "Add the greeting");
  await t.shipMerged("A-1");
  await onDefaultBranch(t, ["A-1"]);
  return t;
}

describe.concurrent("devd worktree sweep removes the worktrees of landed cards", () => {
  test("a landed card with a gone session and a clean worktree loses its worktree and branch", async () => {
    const t = await landed();
    await t.cli(["stop", "eng:A-1"]);
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res.code).toBe(0);
    expect(res.err.split("\n").filter((l) => l.includes("A-1"))).toHaveLength(1);
    expect(existsSync(t.worktree("A-1"))).toBe(false);
    expect(await t.hasBranch("devd/A-1")).toBe(false);
    expect(t.db((s) => s.listWorktrees())).toEqual([]);
  });

  test("an untracked file keeps the worktree", async () => {
    const t = await landed();
    await t.cli(["stop", "eng:A-1"]);
    writeFileSync(join(t.worktree("A-1"), "scratch.txt"), "x\n");
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res.code).toBe(0);
    expect(res.err).toContain("A-1: kept");
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
  });

  test("a file the repository ignores does not keep the worktree", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.commit("A-1", ".gitignore", "build/\n", "Ignore the build output");
    await t.shipMerged("A-1");
    await onDefaultBranch(t, ["A-1"]);
    await t.cli(["stop", "eng:A-1"]);
    mkdirSync(join(t.worktree("A-1"), "build"));
    writeFileSync(join(t.worktree("A-1"), "build", "out.js"), "x\n");
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res.code).toBe(0);
    expect(res.err).not.toContain("A-1: kept");
    expect(existsSync(t.worktree("A-1"))).toBe(false);
    expect(await t.hasBranch("devd/A-1")).toBe(false);
  });

  test("a commit not on the default branch is pushed to the remote, then the worktree and branch go", async () => {
    const t = await landed();
    await t.commit("A-1", "src/late.ts", GREET, "Add a late change");
    const tip = (await t.repo.git(["rev-parse", "devd/A-1"])).trim();
    await t.cli(["stop", "eng:A-1"]);
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res.code).toBe(0);
    expect(existsSync(t.worktree("A-1"))).toBe(false);
    expect(await t.hasBranch("devd/A-1")).toBe(false);
    expect((await t.repo.git(["ls-remote", "origin", "refs/heads/devd/A-1"])).split(/\s+/)[0]).toBe(
      tip,
    );
  });

  test("a running session keeps the worktree", async () => {
    const t = await landed();
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(existsSync(t.worktree("A-1"))).toBe(true);
  });

  test("a card that has not landed keeps the worktree", async () => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    await t.cli(["stop", "eng:A-1"]);
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(await t.hasBranch("devd/A-1")).toBe(true);
  });

  test("a failed removal is a warning, exit is 0 and the other card is removed", async () => {
    const t = await engineerRepo({}, own());
    for (const card of ["A-1", "A-2"]) {
      await t.spawn(card);
      await t.commit(card, `src/${card.toLowerCase()}.ts`, GREET, "Add the greeting file");
      await t.shipMerged(card);
      await t.cli(["stop", `eng:${card}`]);
    }
    await onDefaultBranch(t, ["A-1", "A-2"]);
    // A locked worktree cannot be removed, even with --force.
    await t.repo.git(["worktree", "lock", t.worktree("A-1")]);
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res.code).toBe(0);
    expect(res.err).toContain("warning");
    expect(res.err).toContain("A-1");
    expect(existsSync(t.worktree("A-1"))).toBe(true);
    expect(existsSync(t.worktree("A-2"))).toBe(false);
    expect(await t.hasBranch("devd/A-2")).toBe(false);
  });

  test("a landed card whose directory is gone but whose branch remains is finished", async () => {
    const t = await landed();
    await t.cli(["stop", "eng:A-1"]);
    await t.repo.git(["worktree", "remove", "--force", t.worktree("A-1")]);
    const res = await t.cli(["worktree", "sweep", "--once"]);
    expect(res.code).toBe(0);
    expect(await t.hasBranch("devd/A-1")).toBe(false);
    expect(t.db((s) => s.listWorktrees())).toEqual([]);
  });
});
