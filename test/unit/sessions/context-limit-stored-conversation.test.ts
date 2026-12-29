import { describe, expect, test } from "bun:test";
import { rig, STORED } from "../../helpers/context-restart-rig.ts";

describe("a stored conversation", () => {
  test("a stored conversation is the one resumed", async () => {
    const r = rig({ conversation: STORED });
    expect((await r.resume()).ok).toBe(true);
    expect(r.launched().args.slice(0, 2)).toEqual(["--resume", STORED]);
  });
});
