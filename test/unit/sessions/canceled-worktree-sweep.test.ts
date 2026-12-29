/** The sweep removes a clean worktree of a Canceled card that never merged. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { removeLandedWorktrees } from "../../../src/sessions/worktrees.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup(state: string, status: string) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const path = join(tempDir(), ".devd", "worktrees", "A-1");
  mkdirSync(path, { recursive: true });
  store.upsertCard({
    card_id: CardId.parse("A-1"),
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: state,
    url: "",
    refreshed_at: 1,
  });
  store.insertSession({
    session_id: "00000000-0000-4000-8000-000000000000",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "gone",
    started_at: 1,
  });
  store.recordWorktree({ card_id: "A-1", machine: "hq", path, branch: "devd/A-1", created_at: 1 });
  const git: GitRunner = async ({ args }) =>
    // The repo has no origin, so a Done card's branch has no remote to be pushed to.
    ok({
      exitCode: args[0] === "remote" ? 2 : 0,
      stdout: args.includes("status") ? status : "",
      stderr: "",
    });
  const sweep = () =>
    removeLandedWorktrees({
      store,
      git,
      clock,
      lockDir: join(tempDir(), "locks"),
      transport: undefined,
    });
  return { store, sweep };
}

describe("a card that never merged", () => {
  test("Canceled with a clean worktree is removed", async () => {
    const t = setup("Canceled", "");
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-1"]);
    expect(t.store.getWorktree("A-1", "hq")).toBeNull();
  });

  test("Canceled with unsaved files is kept and the warning names the card", async () => {
    const t = setup("Canceled", "?? notes.txt\n");
    const res = await t.sweep();
    expect(res.removed).toEqual([]);
    expect(res.warnings.filter((w) => w.startsWith("A-1:"))).toHaveLength(1);
    expect(t.store.getWorktree("A-1", "hq")).not.toBeNull();
  });

  test("In Progress with a gone Engineer is kept", async () => {
    const t = setup("In Progress", "");
    const res = await t.sweep();
    expect(res.removed).toEqual([]);
    expect(t.store.getWorktree("A-1", "hq")).not.toBeNull();
  });
});
