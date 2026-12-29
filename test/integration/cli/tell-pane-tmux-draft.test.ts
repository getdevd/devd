import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { noRig, type Rig, rig, SOCKET, TEST_MS } from "../../helpers/tell-pane-rig.ts";

test(
  "a draft in the readline buffer is refused, left as it is, and queued",
  async () => {
    let r: Rig | undefined;
    try {
      r = await rig("clear", "empty");
      await r.tmux("send-keys", "-t", SOCKET, "-l", "--", "half a sentence");
      await r.until((s) => s.includes("half a sentence"), 5_000);
      const res = await r.tell("run it");
      expect(res).toEqual({
        code: 1,
        stdout: "not typed: prompt holds a draft; queued\n",
        stderr: "",
        delivered: 1,
      });
      expect(r.acked()).toBe(false);
      expect(existsSync(r.out)).toBe(false);
      // The owner sends the draft: the buffer held exactly the earlier text.
      await r.tmux("send-keys", "-t", SOCKET, "Enter");
      expect(await r.fileText()).toBe("half a sentence");
    } finally {
      await noRig(r);
    }
  },
  TEST_MS,
);
