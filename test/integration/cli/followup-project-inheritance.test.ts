import { describe, expect, test } from "bun:test";
import { setup } from "../../helpers/followup-file.ts";

// No waits: every call is one in-process command against the fake tracker.
describe("follow-up filing keeps the source card's project and milestone", () => {
  test("followup file, then card show, report the source's project and milestone", async () => {
    const t = setup();
    t.one.put("A-1", "Todo", "source", "", { project: "Apollo", milestone: "M2 Launch" });
    const id = t.seed("Tidy the retry path");
    const filed = await t.file(String(id), "--json");
    expect(filed.code).toBe(0);
    const card = JSON.parse(filed.out).filed_card;
    expect(card).toBe("FAKE-100");
    const shown = await t.cli(["card", "show", card, "--project", "p1", "--json"]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.out)).toMatchObject({ project: "Apollo", milestone: "M2 Launch" });
    const text = await t.cli(["card", "show", card, "--project", "p1"]);
    expect(text.out).toContain("project: Apollo  milestone: M2 Launch");
  });
});
