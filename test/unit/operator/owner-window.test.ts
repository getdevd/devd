import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MessageKind } from "../../../src/core/message-kinds.ts";
import { KIND_CLASS, KIND_ROUTE } from "../../../src/core/message-routes.ts";
import { type NewMessage, Store } from "../../../src/core/store.ts";
import { openOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world(operatorOn: boolean) {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000), { operatorOn });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (id: string, name: string, role: "em" | "operator") =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  row("s-em", "em", "em");
  if (operatorOn) row("s-ops", "ops", "operator");
  return { store, to: (id: number) => store.getMessage(id)?.to_addr };
}

const notice = (
  kind: MessageKind,
  extra: { owner_must_clear?: boolean; type?: "ask" } = {},
): NewMessage & { kind: MessageKind } => ({
  kind,
  type: "message",
  from: "poll",
  to: "owner",
  text: `notice ${kind}`,
  ...extra,
});

describe("a notice from devd's code is not stored at the owner", () => {
  test("goes to its handler with the split on, to em with it off", () => {
    const on = world(true);
    expect(on.to(on.store.addDevdMessage(notice("login-missing")))).toBe("ops");
    expect(on.to(on.store.addDevdMessage(notice("owner-decisions-open")))).toBe("em");
    expect(on.store.ownerMessagesAfter(0)).toEqual([]);
    const off = world(false);
    expect(off.to(off.store.addDevdMessage(notice("login-missing")))).toBe("em");
    expect(off.to(off.store.addDevdMessage(notice("owner-decisions-open")))).toBe("em");
    expect(off.store.ownerMessagesAfter(0)).toEqual([]);
  });

  test("a notice the owner must clear stays at em and keeps its reminder", () => {
    for (const operatorOn of [true, false]) {
      const w = world(operatorOn);
      const id = w.store.addDevdMessage(notice("disk-low", { owner_must_clear: true }));
      expect(w.to(id)).toBe("em");
      expect(w.store.eventsOfKind("owner.push-class").some((e) => e.data.message === id)).toBe(
        true,
      );
      expect(openOwnerRequests(w.store).map((m) => m.id)).toEqual([id]);
      expect(w.store.closeOwnerRequests([id], "handled").ok).toBe(true);
      expect(openOwnerRequests(w.store)).toEqual([]);
    }
  });

  test("asks and kindless lines keep the owner address", () => {
    const w = world(true);
    const ask = w.store.addDevdMessage(notice("ask-escalated", { type: "ask" }));
    const kindlessAsk = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "owner",
      text: "q",
    });
    const line = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "em",
      to: "owner",
      text: "hi",
    });
    expect([w.to(ask), w.to(kindlessAsk), w.to(line)]).toEqual(["owner", "owner", "owner"]);
  });

  test("every kind in the route table leaves the owner's window", () => {
    const w = world(true);
    for (const kind of Object.keys(KIND_CLASS)) {
      const parsed = MessageKind.parse(kind);
      // A kind for a team lead goes to a team lead; every other kind is sent to the owner's address.
      const to = KIND_ROUTE[parsed].handler === "lead" ? "tl:p" : "owner";
      const id = w.store.addDevdMessage({ ...notice(parsed), to });
      expect(w.to(id)).not.toBe("owner");
    }
  });
});
