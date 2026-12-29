import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROUTINE = ["review-cap-raise", "spec-cap-raise", "verify-reset", "milestone-move"];
const OWNER = ["goal", "money", "credential", "new-vm"];

function open(): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

const count = (s: Store) => s.messagesOf(["owner", "em"]).length;
const ask = (s: Store, cls: unknown, text = "BLOCKED may I?") =>
  s.pushToOwner({ kind: "session-ask", type: "ask", from: "poll", text, class: cls });

describe("ask class routing", () => {
  test("a routine class is stored for the EM with routed_from and no owner row", () => {
    for (const cls of ROUTINE) {
      const s = open();
      const res = ask(s, cls);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(s.getMessage(res.id)?.to_addr).toBe("em");
      expect(s.eventsOfKind("ask.routed").map((e) => e.data)).toEqual([
        { message: res.id, routed_from: "owner" },
      ]);
      expect(s.ownerMessagesAfter(0)).toEqual([]);
    }
  });

  test("an owner class is stored for the owner once, and refused text stores none", () => {
    for (const cls of OWNER) {
      const s = open();
      const res = ask(s, cls);
      expect(res.ok).toBe(true);
      expect(s.ownerMessagesAfter(0)).toHaveLength(1);
      const long = ask(s, cls, `BLOCKED ${"x ".repeat(300)}`);
      expect(long).toEqual({ ok: false, reason: "too-long" });
      expect(s.ownerMessagesAfter(0)).toHaveLength(1);
    }
  });

  test("no class and class other are refused with ask-class and store nothing", () => {
    const s = open();
    for (const cls of [undefined, "other"]) {
      expect(ask(s, cls)).toEqual({ ok: false, reason: "ask-class" });
    }
    expect(count(s)).toBe(0);
  });

  test("an ask to em or lead needs no class", () => {
    const s = open();
    const a = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "em",
      text: "q",
    });
    const b = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "lead",
      text: "q",
    });
    expect([s.getMessage(a)?.to_addr, s.getMessage(b)?.to_addr]).toEqual(["em", "lead"]);
  });
});
