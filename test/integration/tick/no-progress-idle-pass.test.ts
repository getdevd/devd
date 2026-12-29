/** With no commit and no pane change, the same run stops and parks the Engineer at minute 30. */
import { describe, expect, test } from "bun:test";
import { runNoProgress } from "../../helpers/no-progress-run.ts";

describe("the no-progress rule through the real tick pass", () => {
  test("an idle Engineer is stopped and parked at 30 minutes", async () => {
    const res = await runNoProgress(false);
    expect(res).toEqual({ stoppedAt: 30, parked: true });
  });
});
