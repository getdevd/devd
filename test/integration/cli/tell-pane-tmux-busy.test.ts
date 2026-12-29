import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { noRig, type Rig, rig, SOCKET, TEST_MS } from "../../helpers/tell-pane-rig.ts";

test(
  "a streaming answer's footer refuses the tell and nothing reaches the script",
  async () => {
    let r: Rig | undefined;
    try {
      r = await rig("clear", "busy");
      await r.until((s) => s.includes("esc to interrupt"), 5_000);
      const res = await r.tell("run it");
      expect(res).toEqual({
        code: 1,
        stdout: "not typed: session is busy; queued\n",
        stderr: "",
        delivered: 1,
      });
      expect(r.acked()).toBe(false);
      expect(existsSync(r.out)).toBe(false);
      expect((await r.until(() => true, 100)).includes("run it")).toBe(false);
    } finally {
      await noRig(r);
    }
  },
  TEST_MS,
);

test(
  "a key typed during the wait before Enter fails the tell and sends no line",
  async () => {
    let r: Rig | undefined;
    try {
      r = await rig("clear", "empty");
      const rg = r;
      // The key lands after the text and before the pre-Enter read: no timing involved.
      r.hooks.afterText = async () => {
        await rg.tmux("send-keys", "-t", SOCKET, "-l", "--", "X");
        await rg.until((s) => s.includes("run devd inboxX"), 5_000);
      };
      const res = await r.tell("run it");
      expect(res.code).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toStartWith("changed failed: ");
      expect(r.acked()).toBe(false);
      expect(existsSync(r.out)).toBe(false);
    } finally {
      await noRig(r);
    }
  },
  TEST_MS,
);
