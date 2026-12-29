import { describe, expect, test } from "bun:test";

const load = async () => {
  const m = await import("../../../src/core/card-sections.ts");
  expect(m.openDecisionFindings).toBeDefined();
  expect(m.closeOpenDecision).toBeDefined();
  expect(m.parseDecided).toBeDefined();
  return m;
};

const card = (open: string | null, decided = "") =>
  `## Goal\n\ng\n\n${decided}${open === null ? "" : `## Open decisions\n\n${open}\n\n`}## Acceptance criteria\n\nC1 | kind: pre-merge | assert: x\n`;
const OWNER = "O1 | who: owner | topic: spend cap | needed: a yes or no";

describe("open decisions section", () => {
  test("a card with no section fails and the finding names the section", async () => {
    const { openDecisionFindings } = await load();
    const f = openDecisionFindings(card(null));
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("## Open decisions");
  });

  test("a card with none has no finding", async () => {
    const { openDecisionFindings } = await load();
    expect(openDecisionFindings(card("none"))).toEqual([]);
  });

  test("an open owner line gives the owner finding with its topic", async () => {
    const { openDecisionFindings } = await load();
    expect(openDecisionFindings(card(OWNER))).toEqual(["owner decision open: spend cap"]);
    expect(openDecisionFindings(card(OWNER))).toEqual(["owner decision open: spend cap"]);
  });

  test("open tl and em lines do not block", async () => {
    const { openDecisionFindings } = await load();
    const open = "O1 | who: tl | topic: a | needed: b\nO2 | who: em | topic: c | needed: d";
    expect(openDecisionFindings(card(open))).toEqual([]);
  });

  test("a malformed line fails", async () => {
    const { openDecisionFindings } = await load();
    const upper = openDecisionFindings(card("O1 | who: Owner | topic: a | needed: b"));
    expect(upper.join("\n")).toContain('who: must be tl, em or owner, not "Owner"');
    const none = openDecisionFindings(card("O1 | topic: a | needed: b"));
    expect(none.join("\n")).toContain("missing who: field");
    const mixed = openDecisionFindings(card("none\nO1 | who: tl | topic: a | needed: b"));
    expect(mixed.join("\n")).toContain('"none" stands with O lines');
    expect(openDecisionFindings(card(""))).toHaveLength(1);
  });

  test("a card with no section fails whatever its number", async () => {
    const { openDecisionFindings } = await load();
    expect(openDecisionFindings(card(null))).toHaveLength(1);
    expect(openDecisionFindings(card("none"))).toEqual([]);
  });
});

describe("closeOpenDecision", () => {
  const decided = "## Decided\n\nD1 | scope: any | topic: old | reason: r\n\n";

  test("moves the line into Decided as the next free D line", async () => {
    const { openDecisionFindings, closeOpenDecision, parseDecided } = await load();
    const closed = closeOpenDecision(
      card(`${OWNER}\nO2 | who: tl | topic: t | needed: n`, decided),
      "O1",
      "yes, 20 USD",
    );
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.value).not.toContain("O1 |");
    expect(closed.value).toContain("O2 | who: tl");
    const entries = parseDecided(closed.value);
    expect(entries.ok && entries.value.map((e) => [e.id, e.topic, e.reason])).toEqual([
      ["D1", "old", "r"],
      ["D2", "spend cap", "yes, 20 USD"],
    ]);
    expect(openDecisionFindings(closed.value)).toEqual([]);
  });

  test("the last open line leaves none, and a missing Decided section is made", async () => {
    const { openDecisionFindings, closeOpenDecision } = await load();
    const closed = closeOpenDecision(card(OWNER), "O1", "yes");
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.value).toContain("## Open decisions\n\nnone");
    expect(closed.value).toContain(
      "## Decided\n\nD1 | scope: any | topic: spend cap | reason: yes",
    );
    expect(openDecisionFindings(closed.value)).toEqual([]);
  });

  test("an unknown id or a multi-line answer is refused", async () => {
    const { closeOpenDecision } = await load();
    expect(closeOpenDecision(card(OWNER), "O2", "yes").ok).toBe(false);
    expect(closeOpenDecision(card(OWNER), "O1", "a\nb").ok).toBe(false);
  });
});
