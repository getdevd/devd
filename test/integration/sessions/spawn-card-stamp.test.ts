import { expect, setDefaultTimeout, test } from "bun:test";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

setDefaultTimeout(30_000);

test("an Engineer start records the card stamp it read", async () => {
  const t = await engineerRepo();
  // The revision is the stored one: two edits of the text make it 3.
  const title = t.tracker.cards.get("A-1")?.title ?? "";
  const base = t.tracker.descriptions.get("A-1") ?? "";
  const edits = [`Second.\n\n${base}`, `Third.\n\n${base}`];
  t.db((s) => {
    for (const description of edits)
      s.saveCardText({ card_id: "A-1", connection: "one", title, description, saved_at: 1 });
  });
  t.tracker.put("A-1", "Todo", title, edits[1]);
  expect(t.db((s) => s.cardState("A-1")?.text_rev)).toBe(3);
  await t.spawn("A-1");
  const reads = t.db((s) => s.eventsOfKind("card.text-read"));
  expect(reads.map((e) => e.data)).toEqual([{ card: "A-1", rev: 3 }]);
});
