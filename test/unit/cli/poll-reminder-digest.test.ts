import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";

test("actual poll summarizes 655 due asks and four cap notices without hiding originals", async () => {
  for (const count of [655, 1310]) {
    const home = homeWith({ projects: {}, claude_model: "fake" });
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw Error(opened.error.kind);
    const store = opened.value;
    try {
      const ids = Array.from({ length: count }, (_, n) =>
        store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: n === count - 1 ? "tl:current" : "tl:old",
          to: "em",
          text: n === count - 1 ? "current actionable request" : `private historical request ${n}`,
          acked: n !== count - 1,
        }),
      );
      const capIds: number[] = [];
      for (let n = 0; n < (count === 655 ? 4 : 8); n++) {
        const id = store.addMessage({
          kind: "session-tell",
          type: "message",
          from: "tl:old",
          to: "em",
          text: "private cap finding",
        });
        capIds.push(id);
      }
      // Notice events can arrive out of order; recency belongs to the original message.
      for (const id of [...capIds].reverse())
        store.appendEvent("spec.cap-noticed", { card: `A-${id}`, message: id, to: "em" });
      const originals = [
        ...ids.map((id, n) => ({
          id,
          type: "ask",
          from_addr: n === count - 1 ? "tl:current" : "tl:old",
          to_addr: "em",
          text: n === count - 1 ? "current actionable request" : `private historical request ${n}`,
          acked_at: n === count - 1 ? null : clock.now(),
          created_at: clock.now(),
          reply_to: null,
        })),
        ...capIds.map((id) => ({
          id,
          type: "message",
          from_addr: "tl:old",
          to_addr: "em",
          text: "private cap finding",
          acked_at: null,
          created_at: clock.now(),
          reply_to: null,
        })),
      ];
      clock.advance(11 * 60_000);
      await run(["poll"], { home, clock });
      const reminders = store
        .messagesOf(["em"])
        .filter((m) => m.from_addr === "poll" && m.message_kind !== "login-missing");
      expect(reminders).toHaveLength(2);
      const asks = reminders.find((m) => m.text.startsWith("unanswered:"));
      const caps = reminders.find((m) => m.text.startsWith("specification caps:"));
      expect(asks?.text).toContain(`${count} requests`);
      expect(caps?.text).toContain(`${capIds.length} notices`);
      expect(asks?.text.split("Recent request IDs: ")[1]?.split(". Full")[0]).toBe(
        ids.slice(-5).reverse().join(", "),
      );
      expect(caps?.text.split("Recent notice IDs: ")[1]?.split(". Full")[0]).toBe(
        capIds.slice(-5).reverse().join(", "),
      );
      for (const reminder of reminders) {
        expect(reminder.text.length).toBeLessThan(300);
        expect(reminder.text).toContain("devd messages em --json");
        expect(reminder.text).not.toContain("private");
      }
      expect(asks?.text).toContain(String(ids.at(-1)));
      const history = await run(["messages", "em", "--json"], { home, clock });
      expect(history.code).toBe(0);
      const rows = JSON.parse(history.out).messages;
      for (const original of originals)
        expect(rows.find((m: { id: number }) => m.id === original.id)).toMatchObject(original);
      await run(["poll"], { home, clock });
      expect(
        store
          .messagesOf(["em"])
          .filter((m) => m.from_addr === "poll" && m.message_kind !== "login-missing"),
      ).toHaveLength(2);
      clock.advance(30 * 60_000);
      await run(["poll"], { home, clock });
      expect(
        store
          .messagesOf(["em"])
          .filter((m) => m.from_addr === "poll" && m.message_kind !== "login-missing"),
      ).toHaveLength(4);
    } finally {
      store.close();
    }
  }
}, 15_000);
