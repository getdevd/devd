import { expect, test } from "bun:test";
import { noRig, type Rig, rig, T, TEST_MS } from "../../helpers/tell-pane-rig.ts";

test(
  "types text with shell and Unicode characters into a prompt that shows a dim suggestion",
  async () => {
    let r: Rig | undefined;
    try {
      r = await rig("clear", "dim");
      const res = await r.tell(T);
      expect(res).toEqual({ code: 0, stdout: "typed\n", stderr: "", delivered: 0 });
      // The prompt gets a pointer to the message, not its text.
      expect(await r.fileText()).toBe("devd: new message 1 from owner; run devd inbox");
      expect(r.acked()).toBe(false);
      expect(r.extraEnters()).toBe(0);
    } finally {
      await noRig(r);
    }
  },
  TEST_MS,
);

test(
  "types the pointer into a prompt whose dim suggestion wraps onto two lines",
  async () => {
    let r: Rig | undefined;
    try {
      r = await rig("clear", "wrapped");
      const res = await r.tell(T);
      expect(res).toEqual({ code: 0, stdout: "typed\n", stderr: "", delivered: 0 });
      expect(await r.fileText()).toBe("devd: new message 1 from owner; run devd inbox");
      expect(r.acked()).toBe(false);
      expect(r.extraEnters()).toBe(0);
    } finally {
      await noRig(r);
    }
  },
  TEST_MS,
);
