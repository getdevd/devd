import { describe, expect, test } from "bun:test";

const TL_ID = "s-tl-1";
const ENG_ID = "s-eng-1";
const rows: Record<string, { name: string }> = {
  [TL_ID]: { name: "tl:devd" },
  [ENG_ID]: { name: "eng:MOX-2880" },
};
const store = { getSession: (id: string) => rows[id] ?? null };

/** Loads the module inside the test, so a base without the change fails by assertion. */
const load = async () => {
  const mod = await import("../../../src/messages/pointer.ts").catch(() => null);
  expect(mod?.senderRole).toBeDefined();
  if (mod === null) throw new Error("no pointer module");
  return mod;
};

describe("pointer sender role", () => {
  test("pushPointer shows the role address of a session id", async () => {
    const { pushPointer } = await load();
    expect(pushPointer(5, TL_ID, store)).toBe("devd: new message 5 from tl:devd; run devd inbox");
  });

  test("wakePointer maps every sender", async () => {
    const { wakePointer } = await load();
    const line = wakePointer(
      [
        { id: 1, from_addr: TL_ID },
        { id: 2, from_addr: ENG_ID },
        { id: 3, from_addr: "owner" },
      ],
      store,
    );
    expect(line).toBe(
      "devd: new messages 1, 2, 3 from tl:devd, eng:MOX-2880, owner; run devd inbox",
    );
  });

  test("a role address or an unknown id stays as given", async () => {
    const { senderRole } = await load();
    expect(senderRole(store, "em")).toBe("em");
    expect(senderRole(store, "s-unknown")).toBe("s-unknown");
  });
});
