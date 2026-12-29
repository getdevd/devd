import { describe, expect, test } from "bun:test";
import type { Store } from "../../../src/core/store.ts";
import { sendWorld } from "../../helpers/send.ts";

async function openIds(store: Store): Promise<number[]> {
  const mod = await import("../../../src/poll/owner-reply.ts");
  expect(mod.openAsks).toBeDefined();
  return mod.openAsks(store).map((m) => m.id);
}
const ids = (w: ReturnType<typeof sendWorld>) => openIds(w.store);

describe("openAsks", async () => {
  test("replies close an ask by pair", async () => {
    const w = sendWorld();
    const fourth = w.send("ask", "tl:fourth", "owner");
    for (const who of ["tl:devd", "em", "tl:other"]) {
      const a1 = w.send("ask", who, "owner");
      expect(await ids(w)).toContain(a1);
      w.send("message", "owner", "tl:unrelated");
      expect(await ids(w)).toContain(a1);
      w.send("message", "owner", who);
      expect(await ids(w)).not.toContain(a1);
      const a2 = w.send("ask", who, "owner");
      expect(await ids(w)).toContain(a2);
      w.send("ask", "owner", who, a2);
      expect(await ids(w)).not.toContain(a2);
    }
    expect(await ids(w)).toEqual([fourth]);
  });

  test("messages and asks to others are not listed", async () => {
    const w = sendWorld();
    const fourth = w.send("ask", "tl:fourth", "owner");
    w.send("message", "tl:devd", "owner");
    w.send("ask", "em", "tl:devd");
    const target = w.send("message", "em", "tl:devd");
    w.send("message", "tl:devd", "owner", target);
    expect(await ids(w)).toEqual([fourth]);
  });

  test("an owner reply closes an ask whatever its reply_to", async () => {
    const w = sendWorld();
    const a = w.send("ask", "tl:devd", "owner");
    const unrelated = w.send("message", "em", "owner");
    w.send("message", "owner", "tl:devd", unrelated);
    const b = w.send("ask", "tl:devd", "owner");
    expect(await ids(w)).toEqual([b]);
    w.send("message", "owner", "tl:devd");
    expect(await ids(w)).toEqual([]);
    expect(a).toBeLessThan(b);
  });
});
