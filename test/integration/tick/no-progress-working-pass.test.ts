/** A working Engineer that commits and changes its pane with no devd call is never stopped in 60 minutes. */
import { describe, expect, test } from "bun:test";
import { runNoProgress } from "../../helpers/no-progress-run.ts";

describe("the no-progress rule through the real tick pass", () => {
  test("a working Engineer is never stopped", async () => {
    const res = await runNoProgress(true);
    expect(res).toEqual({ stoppedAt: null, parked: false });
  });
});
