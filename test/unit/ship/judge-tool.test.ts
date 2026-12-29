import { expect, test } from "bun:test";
import type { ReviewSettings } from "../../../src/cli/hq-ops.ts";
import { judgeOf } from "../../../src/cli/ship.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";

/** The tool and model the judge asks its factory for, under the resolved review settings. */
function judgeAsks(settings: ReviewSettings | null) {
  const fake = new FakeReviewer(() => {
    throw new Error("the judge is not called here");
  });
  const clock = new FakeClock(1);
  judgeOf({ judge: fake.factory(), clock }, new MemoryLogger(clock), settings).judge?.make();
  return { tools: fake.toolsGiven, models: fake.modelsGiven };
}

test("the ship judge uses the resolved review tool and model", () => {
  expect(judgeAsks({ tool: "claude", model: "m1" })).toEqual({
    tools: ["claude"],
    models: ["m1"],
  });
  expect(judgeAsks({ tool: "codex", model: "m2" })).toEqual({
    tools: ["codex"],
    models: ["m2"],
  });
  expect(judgeAsks({ tool: "claude", model: null })).toEqual({
    tools: ["claude"],
    models: ["latest"],
  });
  expect(judgeAsks(null).tools).toEqual([]);
});
