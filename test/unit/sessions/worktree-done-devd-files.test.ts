import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store, type WorktreeRow } from "../../../src/core/store.ts";
import {
  dirTestFor,
  readTextFor,
  removeIfSaved,
  runnerFor,
} from "../../../src/sessions/worktrees.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { porcelain } from "../../helpers/status-tree.ts";
import { tempDir } from "../../helpers/tmp.ts";

const UNSAVED = "the worktree has changes that are not saved";
const CONFIG = JSON.stringify({ lint: ["true"], test: ["true"], test_report: "r.xml" });

/** A worktree whose status shows these files; every other git command exits 0 with no output. */
function removal(
  tree: { untracked: readonly string[]; modified?: readonly string[] },
  done = true,
) {
  const root = tempDir("devd-wt-done-");
  const row: WorktreeRow = {
    card_id: "A-1",
    machine: "hq",
    path: join(root, ".devd", "worktrees", "A-1"),
    branch: "devd/A-1",
    created_at: 1,
  };
  mkdirSync(row.path, { recursive: true });
  writeFileSync(join(root, ".devd", "config.json"), CONFIG);
  const git: GitRunner = async (req) =>
    ok({
      exitCode: 0,
      stdout: req.args.includes("status") ? porcelain(tree, req.args) : "",
      stderr: "",
    });
  const deps = { git, transport: undefined };
  const machine = {
    runner: runnerFor("hq", deps),
    dirTest: dirTestFor("hq", deps),
    readText: readTextFor("hq", deps),
  };
  const s = Store.open(join(tempDir("devd-wt-done-"), "db"), new FakeClock(1_000), {});
  if (!s.ok) throw new Error("store");
  // A Done card has a save step; a Canceled card has none.
  const save = done ? async () => ok(null) : undefined;
  return removeIfSaved(row, s.value, machine, undefined, undefined, save);
}

describe("a merged worktree with only the files devd writes into .devd/", () => {
  test("is removed", async () => {
    const files = [
      ".devd/setup-done",
      ".devd/handoff.md",
      ".devd/junit.xml",
      ".devd/clean-rebase.json",
      ".devd/proposal.md",
      ".devd/base-stage-report-0123abcd-1.txt",
    ];
    expect(await removal({ untracked: files })).toEqual(ok(null));
  });

  test("is kept when the card is Canceled, except for the setup marker", async () => {
    expect(await removal({ untracked: [".devd/handoff.md"] }, false)).toEqual(ok(UNSAVED));
    expect(await removal({ untracked: [".devd/setup-done"] }, false)).toEqual(ok(null));
  });

  test("is kept when a file outside .devd/ also changed", async () => {
    expect(await removal({ untracked: [".devd/handoff.md", "src/x.ts"] })).toEqual(ok(UNSAVED));
    expect(await removal({ untracked: [".devd/handoff.md"], modified: ["src/x.ts"] })).toEqual(
      ok(UNSAVED),
    );
  });
});
