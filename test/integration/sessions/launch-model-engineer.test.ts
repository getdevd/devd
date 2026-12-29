/**
 * The model of an Engineer start, which makes a real git worktree: `devd spawn engineer` and
 * `devd worker start` run through the real Claude runner, and the argv it makes is read.
 * (The other roles and the resumes are in test/unit/config-models.test.ts.)
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { gitRunner } from "../../../src/vcs/git.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import {
  A,
  C,
  claudeArgv,
  D,
  DENIED,
  type Entry,
  expectModel,
  PERMISSIONS,
  type Who,
  world,
} from "../../helpers/launch-model.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

// Each git child of a start has a 0.5 s deadline (set by the world helper).
setDefaultTimeout(130_000);

const EXPECTED: Record<Who, string> = { "engineer-1-3": C, "engineer-11+": D, tl: "", em: "" };
const ENTRIES: readonly Entry[] = ["spawn", "worker"];
const ENGINEERS: readonly Who[] = ["engineer-1-3", "engineer-11+"];

describe("an Engineer start resolves the model", () => {
  for (const entry of ENTRIES) {
    for (const who of ENGINEERS) {
      test(`${entry}: ${who} gets ${EXPECTED[who]} in the argv and the segment`, () =>
        GitRepo.create({ "README.md": "one\n" }).then((r) =>
          expectModel(entry, who, EXPECTED[who], {
            dir: r.dir,
            git: gitRunner,
            clock: new SupervisedClock(1_000_000),
          }),
        ));
    }
  }

  test("worker: with no models key the Engineer argv is the fixed one with claude_model", async () => {
    const w = await world(
      undefined,
      (await GitRepo.create({ "README.md": "one\n" })).dir,
      gitRunner,
      new SupervisedClock(1_000_000),
    );
    expect((await w.launch("worker", "engineer-1-3")).code).toBe(0);
    expect(claudeArgv(w.launches)).toEqual([
      "--session-id",
      "11111111-1111-4111-8111-111111111111",
      "--remote-control",
      "eng:A-1",
      "--model",
      A,
      ...PERMISSIONS,
      "--append-system-prompt-file",
      join(w.home, ".devd", "roles", "engineer.md"),
      ...DENIED,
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
