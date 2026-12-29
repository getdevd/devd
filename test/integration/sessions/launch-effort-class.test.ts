/**
 * The effort of an Engineer start, which makes a real git worktree: `devd spawn engineer` and
 * `devd worker start` run through the real Claude runner, and the argv it makes is read.
 * (The TL and the resumes are in test/unit/config-effort-class.test.ts.)
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { gitRunner } from "../../../src/vcs/git.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import {
  claudeArgv,
  type EffortWho,
  type Entry,
  expectEffort,
  world,
} from "../../helpers/launch-model.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

// Each git child of a start has a 0.5 s deadline (set by the world helper).
setDefaultTimeout(130_000);

const EXPECTED: Record<EffortWho, string> = {
  "engineer-1-3": "medium",
  "engineer-4-10": "low",
  "engineer-11+": "xhigh",
  tl: "",
  em: "",
};
const ENTRIES: readonly Entry[] = ["spawn", "worker"];
const ENGINEERS: readonly EffortWho[] = ["engineer-1-3", "engineer-4-10", "engineer-11+"];

describe("an Engineer start resolves the effort", () => {
  for (const entry of ENTRIES) {
    for (const who of ENGINEERS) {
      test(`${entry}: ${who} gets ${EXPECTED[who]} in the argv and the segment`, () =>
        GitRepo.create({ "README.md": "one\n" }).then((r) =>
          expectEffort(entry, who, EXPECTED[who], {
            dir: r.dir,
            git: gitRunner,
            clock: new SupervisedClock(1_000_000),
          }),
        ));
    }
  }

  test("worker: string-only effort gives the fixed argv", async () => {
    const w = await world(
      undefined,
      (await GitRepo.create({ "README.md": "one\n" })).dir,
      gitRunner,
      new SupervisedClock(1_000_000),
      { effort: { engineer: "low" } },
    );
    expect((await w.launch("worker", "engineer-1-3")).code).toBe(0);
    expect(claudeArgv(w.launches)).toEqual([
      "--session-id",
      "11111111-1111-4111-8111-111111111111",
      "--remote-control",
      "eng:A-1",
      "--model",
      "model-a",
      "--effort",
      "low",
      "--settings",
      '{"env":{"CLAUDE_CODE_EFFORT_LEVEL":"low"}}',
      "--permission-mode",
      "bypassPermissions",
      "--allow-dangerously-skip-permissions",
      "--append-system-prompt-file",
      join(w.home, ".devd", "roles", "engineer.md"),
      "--disallowedTools",
      "Bash(git push:*)",
      "Bash(gh pr create:*)",
      "Bash(gh pr merge:*)",
      "Bash(git config core.hooksPath:*)",
      "Artifact",
      "SendFeedback",
      "Workflow",
      "AskUserQuestion",
      "ScheduleWakeup",
      "ReportFindings",
      "ReadNotifications",
      "ListAgents",
      "Skill",
      "Agent",
      "--tools",
      "Bash",
      "Read",
      "Edit",
      "Write",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--",
    ]);
  });
});
