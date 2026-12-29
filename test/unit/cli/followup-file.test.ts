import { describe, expect, test } from "bun:test";
import { createCalls, KEY, NO_BACKLOG, newCards, setup } from "../../helpers/followup-file.ts";

// The gated concurrency scenarios live in test/integration/cli/followup-file-race.test.ts.

describe("devd followup file", () => {
  test("creating a tracker issue still requires its credential", async () => {
    const t = setup();
    t.seed("retain diagnosis");
    const result = await t.cli(
      ["followup", "file", "1", "--project", "p1", "--type", "bug", "--priority", "medium"],
      { env: { HOME: t.home, K1: "", K2: "" } },
    );
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("K1");
    expect(t.rows()[0]).toMatchObject({ status: "open", filed_card: null });
    expect(createCalls(t.one)).toBe(0);
  });

  test("happy path files a backlog card and marks the row filed", async () => {
    const t = setup();
    const text = "\n  \nFix the flaky retry\nsecond line";
    t.seed(text);
    t.clock.advance(5);
    const res = await t.file("1");
    expect(res).toMatchObject({
      code: 0,
      out: "filed follow-up 1 as FAKE-100 https://example.test/FAKE-100\n",
    });
    expect(t.one.cards.get("FAKE-100")).toMatchObject({
      state: { id: "b1" },
      title: "Fix the flaky retry",
    });
    expect(t.one.descriptions.get("FAKE-100")).toBe(`${text}\n\nSource: https://example.test/A-1`);
    expect(t.rows()[0]).toMatchObject({
      status: "filed",
      filed_card: "FAKE-100",
      closed_at: 5,
      claim_token: null,
    });
    expect(createCalls(t.one)).toBe(1);
  });

  test("--json prints the five keys", async () => {
    const t = setup();
    t.seed("do it");
    const res = await t.file("1", "--json");
    expect(res.code).toBe(0);
    expect(JSON.parse(res.out)).toEqual({
      connection: "one",
      id: 1,
      status: "filed",
      filed_card: "FAKE-100",
      url: "https://example.test/FAKE-100",
    });
  });

  test("title rule", async () => {
    const t = setup();
    const emoji = "😀";
    const cases: [string, string][] = [
      ["a".repeat(80), "a".repeat(80)],
      ["a".repeat(81), "a".repeat(80)],
      [`${"a".repeat(79)}${emoji}`, `${"a".repeat(79)}${emoji}`],
      [`${"a".repeat(79)}${emoji}${emoji}`, `${"a".repeat(79)}${emoji}`],
      ["   padded   \nmore", "padded"],
    ];
    for (const [text, title] of cases) {
      const id = t.seed(text);
      expect((await t.file(String(id))).code).toBe(0);
      const card = [...t.one.cards.values()].find((c) => c.id === `FAKE-${99 + id}`);
      expect(card?.title).toBe(title);
      expect(t.one.descriptions.get(`FAKE-${99 + id}`)).toStartWith(text);
    }
    const blank = t.seed(" \n\n  ");
    const before = t.one.calls.length;
    const res = await t.file(String(blank));
    expect(res.code).toBe(1);
    expect(res.err).toContain("has no text to use as a title");
    expect(t.one.calls.length).toBe(before);
    expect(t.rows().at(-1)).toMatchObject({ status: "open" });
  });

  test("no backlog state releases the row; a later run works", async () => {
    const noBacklog = [...NO_BACKLOG];
    const t = setup(noBacklog);
    t.seed("x");
    const res = await t.file("1");
    expect(res.code).toBe(1);
    expect(res.err).toContain("no backlog state");
    expect(t.one.calls.filter((c) => c.op === "createCard")).toHaveLength(1);
    expect(t.rows()[0]).toMatchObject({ status: "open", claim_token: null });

    noBacklog.push({ id: "b2", name: "Triage", type: "backlog" });
    expect((await t.file("1")).code).toBe(0);
    expect(t.rows()[0]).toMatchObject({ status: "filed", filed_card: "FAKE-100" });
    expect(t.one.cards.get("FAKE-100")?.state.id).toBe("b2");
  });

  test("tracker failures are redacted and leave the row open", async () => {
    const t = setup();
    t.seed("x");
    t.one.failOps.add("createCard");
    t.one.failOnlyWith = { kind: "request-failed", detail: `bad key ${KEY}` };
    const res = await t.file("1");
    expect(res.code).toBe(1);
    expect(res.err).toContain("request failed");
    expect(res.err + res.out).not.toContain(KEY);
    expect(t.rows()[0]).toMatchObject({
      status: "open",
      claim_token: null,
      filing_started_at: null,
    });
    t.one.failOps.clear();
    expect((await t.file("1")).code).toBe(0);

    const u = setup();
    u.seed("x");
    u.one.failOps.add("card");
    u.one.failOnlyWith = { kind: "request-failed", detail: `denied for ${KEY}` };
    const r2 = await u.file("1");
    expect(r2.code).toBe(1);
    expect(r2.err).toContain("denied for [redacted]");
    expect(r2.err + r2.out).not.toContain(KEY);
    expect(u.rows()[0]).toMatchObject({ status: "open" });
    expect(createCalls(u.one)).toBe(0);
  });

  test("a row of another connection is not found", async () => {
    const t = setup();
    const id = t.seed("other", "open", "two");
    const before = t.rows();
    const res = await t.file(String(id));
    expect(res.code).toBe(1);
    expect(res.err).toContain("not found");
    expect(t.one.calls).toEqual([]);
    expect(t.two.calls).toEqual([]);
    expect(t.rows()).toEqual(before);

    t.seed("mine");
    const mine = await t.file("2");
    expect(mine.code).toBe(0);
    expect(t.two.calls).toEqual([]);
    expect(newCards(t.one)).toHaveLength(1);
    expect(t.rows().map((r) => r.status)).toEqual(["open", "filed"]);

    // The same source card id A-1 in connection two files its own row into fake two only.
    const oneCalls = t.one.calls.length;
    const theirs = await t.cli([
      "followup",
      "file",
      String(id),
      "--project",
      "p2",
      "--type",
      "bug",
      "--priority",
      "medium",
    ]);
    expect(theirs.code).toBe(0);
    expect(t.one.calls).toHaveLength(oneCalls);
    expect(newCards(t.one)).toEqual(["FAKE-100"]);
    expect(newCards(t.two)).toEqual(["FAKE-100"]);
    expect(t.two.calls.filter((c) => c.op === "createCard")).toHaveLength(1);
    expect(t.two.descriptions.get("FAKE-100")).toBe("other\n\nSource: https://example.test/A-1");
    expect(t.rows().map((r) => r.status)).toEqual(["filed", "filed"]);
  });

  test("refusals make no tracker call", async () => {
    const t = setup();
    const filed = t.seed("a", "filed");
    const dropped = t.seed("b", "dropped");
    const filing = t.seed("c", "filing");
    t.clock.advance(100_000);
    const before = t.rows();
    const expectRefused = async (args: string[], text: string) => {
      const res = await t.file(...args);
      expect(res.code).toBe(1);
      expect(res.err).toContain(text);
    };
    await expectRefused([String(filed)], "is already filed as FAKE-100");
    await expectRefused([String(dropped)], "is dropped");
    await expectRefused([String(filing)], "is being filed");
    await expectRefused([String(filing), "--again"], "is being filed");
    await expectRefused([String(filed), "--again"], "is already filed");
    await expectRefused([String(dropped), "--again"], "is dropped");
    for (const bad of ["abc", "0"]) expect((await t.file(bad)).code).toBe(2);
    expect(t.one.calls).toEqual([]);
    expect(t.rows()).toEqual(before);
  });

  test("a stale claim needs --again", async () => {
    const t = setup();
    const id = t.seed("x", "filing");
    t.clock.advance(600_001);
    const res = await t.file(String(id));
    expect(res.code).toBe(1);
    expect(res.err).toContain("may already hold the card");
    expect(t.one.calls).toEqual([]);
    expect(t.rows()[0]).toMatchObject({ status: "filing" });

    expect((await t.cli(["followup", "drop", "1", "--reason", "x", "--project", "p1"])).code).toBe(
      0,
    );
    const again = t.seed("y", "filing");
    // Seeded at 600_001, so age it past the limit again.
    t.clock.advance(600_001);
    expect((await t.file(String(again), "--again")).code).toBe(0);
    expect(t.rows()[1]).toMatchObject({ status: "filed", claim_token: null });
    expect(createCalls(t.one)).toBe(1);
  });
});
