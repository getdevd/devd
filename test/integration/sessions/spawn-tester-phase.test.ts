/**
 * The Tester phase: `devd spawn engineer --card <id> --tester` starts an Engineer session with
 * the Tester prompt in the card's worktree. After a commit and the end of that session, the plain
 * spawn starts the Engineer in the same worktree. A real git repo and worktree; the runner is
 * faked behind the real Claude launcher, and the prompt file it names is read.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gitRunner } from "../../../src/vcs/git.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { claudeArgv, world } from "../../helpers/launch-model.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

// The longest chain of deadlines: the fixture repo (three git calls of 30 s, built once), two
// starts with a 10 s manifest git call each (20 s), and the commit and the log with 5 s each
// (10 s) = 120 s. The worktree git calls (0.5 s each) are small against that. The test timeout
// and the file budget are 130 s.
setDefaultTimeout(130_000);

const ENGINEER_LINE = "You are the Engineer session that devd started";
const TESTER_LINE = "# Role: Tester";

const promptOf = (argv: readonly string[]): string =>
  readFileSync(argv[argv.indexOf("--append-system-prompt-file") + 1] ?? "", "utf8");
const cwdOf = (
  launches: readonly { args?: readonly string[] | undefined }[],
  at: number,
): string => {
  const args = launches[at]?.args ?? [];
  return args[args.indexOf("--working-directory") + 1] ?? "";
};

describe("the Tester phase", () => {
  test("the Tester and then the Engineer start in one worktree with different prompts", async () => {
    const repo = await GitRepo.create({ "README.md": "one\n" });
    const w = await world(undefined, repo.dir, gitRunner, new SupervisedClock(1_000_000));

    const first = await w.cli(["spawn", "engineer", "--card", "A-1", "--tester"]);
    expect(first.err).toBe("");
    expect(first.code).toBe(0);
    const tester = promptOf(claudeArgv(w.launches));
    expect(tester).toContain(TESTER_LINE);
    expect(tester).not.toContain(ENGINEER_LINE);
    const cwd = cwdOf(w.launches, 0);
    expect(cwd).toBe(join(w.repo.dir, ".devd", "worktrees", "A-1"));

    // The Tester commits a test file, then its session ends.
    await repo.git(["-C", cwd, "commit", "-q", "--allow-empty", "-m", "Add tests"], 5_000);
    w.unit.down = true;
    w.nextIds.push("0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f11");
    w.launches.length = 0;

    const second = await w.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(second.err).toBe("");
    expect(second.code).toBe(0);
    const engineer = promptOf(claudeArgv(w.launches));
    expect(engineer).toContain(ENGINEER_LINE);
    expect(engineer).not.toContain(TESTER_LINE);
    expect(cwdOf(w.launches, 0)).toBe(cwd);
    expect(await repo.git(["-C", cwd, "log", "--format=%s"], 5_000)).toContain("Add tests");
  });

  test("--tester with another role is refused", async () => {
    const w = await world(undefined);
    const res = await w.cli(["spawn", "tl", "--project", "P", "--tester"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("--tester applies to an Engineer only");
    expect(w.launches).toHaveLength(0);
  });
});
