import { describe, expect, test } from "bun:test";
import { typableText } from "../../../src/messages/typable.ts";

/** Loads the module inside the test, so a base without it fails by assertion. */
const load = async () => {
  const mod = await import("../../../src/messages/pointer.ts").catch(() => null);
  expect(mod?.pushPointer).toBeDefined();
  if (mod === null) throw new Error("no pointer module");
  return mod.pushPointer;
};

const none = { getSession: () => null };

const oneLineUnder400 = (t: string) => {
  expect(t).not.toMatch(/[\r\n]/);
  expect(t.length).toBeLessThan(400);
  expect(typableText(t)).toBe(true);
};

describe("pushPointer", () => {
  test("names the message and the sender", async () => {
    const pushPointer = await load();
    expect(pushPointer(7, "owner", none)).toBe("devd: new message 7 from owner; run devd inbox");
  });

  test("a long sender with newlines and control characters stays one typable line", async () => {
    const pushPointer = await load();
    const sender = `${"a\nb\r\x1b[31m\t".repeat(500)}end`;
    const p = pushPointer(1, sender, none);
    oneLineUnder400(p);
    expect(p).toContain("devd: new message 1 from a b");
  });

  test("a lone surrogate in the kept sender is replaced; wide characters are cut whole", async () => {
    const pushPointer = await load();
    const p = pushPointer(1, `ab\ud800cd${"😀".repeat(5000)}`, none);
    oneLineUnder400(p);
    expect(p).toContain("from ab\ufffdcd😀");
    expect(p.isWellFormed()).toBe(true);
    expect(Array.from(p.slice(p.indexOf("from ") + 5, p.indexOf(";")))).toHaveLength(100);
  });

  test("the largest id the schema allows appears whole", async () => {
    const pushPointer = await load();
    const id = Number.MAX_SAFE_INTEGER;
    const p = pushPointer(id, "x".repeat(10_000), none);
    oneLineUnder400(p);
    expect(p).toContain(` message ${id} from `);
  });

  test("a blank sender is named unknown", async () => {
    const pushPointer = await load();
    expect(pushPointer(2, " \n ", none)).toBe("devd: new message 2 from unknown; run devd inbox");
  });
});
