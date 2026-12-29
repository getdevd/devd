import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import type { ReviewTool } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";

describe("selectReviewer", () => {
  test("calls only the factory of the given tool, with the same model", async () => {
    const select = await import("../../../src/gates/review/select.ts").catch(() => null);
    expect(select?.selectReviewer).toBeDefined();
    const clock = new FakeClock();
    const logger = new MemoryLogger(clock);
    const tools: ReviewTool[] = ["claude", "codex"];
    for (const tool of tools) {
      const claude = new FakeReviewer(() => ok({ message: "", usage: null }));
      const codex = new FakeReviewer(() => ok({ message: "", usage: null }));
      const factory = select?.selectReviewer({
        claude: claude.factory(),
        codex: codex.factory(),
        vertex: codex.factory(),
        openrouter: codex.factory(),
      });
      factory?.({ clock, logger, model: "m-1", tool });
      const [used, other] = tool === "claude" ? [claude, codex] : [codex, claude];
      expect(used.modelsGiven).toEqual(["m-1"]);
      expect(other.modelsGiven).toEqual([]);
    }
  });
});
