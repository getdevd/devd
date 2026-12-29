import { describe, expect, test } from "bun:test";
import { budgetShape, type DeciderSlot } from "../../../src/poll/block-decision.ts";

const claude: DeciderSlot = {
  alias: "c",
  tool: "claude",
  model: "claude-sonnet-5-5",
  provider: "anthropic",
};

describe("budgetShape", () => {
  test("a claude session gets 80 percent of the budget left as its limit, which leaves a margin", () => {
    const args = budgetShape(claude, 0.5)?.args(["--print"]);
    expect(args).toEqual(["--print", "--max-budget-usd", "0.4000"]);
  });

  test("a codex session has no such limit", () => {
    expect(budgetShape({ ...claude, tool: "codex" }, 0.5)).toBeUndefined();
  });
});
