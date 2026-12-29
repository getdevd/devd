/** The owner's words `finding <id> yes|no <reason>` answer a finding on each route. */
import { describe, expect, test } from "bun:test";
import { answerFromOwnerText } from "../../../src/core/owner-answer.ts";
import { addOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { findingWorld } from "../../helpers/finding-world.ts";

/** The four callers pass the text with these options. */
const ROUTES: [string, Parameters<typeof answerFromOwnerText>[2]][] = [
  ["hook", { requireReplyWord: true }],
  ["hq ops", { requireReplyWord: true }],
  ["messages", { requireReplyWord: true }],
  ["owner reply", { subject: null }],
];

function reported() {
  const w = findingWorld();
  const id = w.file("wait-left-to-session", {}, "reported");
  return { w, id };
}

describe("owner answers of findings", () => {
  for (const [route, opts] of ROUTES) {
    test(`yes approves and orders one card (${route})`, () => {
      const { w, id } = reported();
      answerFromOwnerText(w.store, `finding ${id} yes`, opts);
      expect(w.gap(id).state).toBe("approved");
      const answers = w.store.gapChanges(id).filter((c) => c.change === "answer");
      expect(answers).toHaveLength(1);
      expect(answers[0]?.by).toBe("owner");
      expect(answers[0]?.detail.answer).toBe("approve");
      expect(answers[0]?.detail.owner_prompt).toBeUndefined();
      const told = w.store.messagesOf(["em"]).filter((m) => m.message_kind === "gap-approved");
      expect(told).toHaveLength(1);
      expect(told[0]?.text).toContain("fix of wait-left-to-session");
      expect(told[0]?.text).toContain(`devd gap fix ${id} <card>`);
    });

    test(`no declines with the reason (${route})`, () => {
      const { w, id } = reported();
      answerFromOwnerText(w.store, `finding ${id} no we replace that rule next week`, opts);
      expect(w.gap(id).state).toBe("declined");
      const [a] = w.store.gapChanges(id).filter((c) => c.change === "answer");
      expect(a?.detail.reason).toBe("we replace that rule next week");
    });

    test(`other text stores nothing (${route})`, () => {
      const { w, id } = reported();
      answerFromOwnerText(w.store, `finding ${id} looks wrong`, opts);
      expect(w.gap(id).state).toBe("reported");
      expect(w.store.gapChanges(id)).toHaveLength(0);
    });
  }

  test("a gap word answers a gap, and the wrong word answers nothing", () => {
    const w = findingWorld();
    const f = w.file("a-finding", {}, "reported");
    const g = w.store.saveGap({
      project: "p",
      cause_kind: "deploy",
      resource: "staging",
      state: "reported",
      cards: ["A-1", "B-1"],
      count_at_report: 2,
      waiting_at: null,
      landed_at: null,
    });
    answerFromOwnerText(w.store, `gap ${f} yes. finding ${g} yes`);
    expect(w.gap(f).state).toBe("reported");
    expect(w.gap(g).state).toBe("reported");
    answerFromOwnerText(w.store, `gap ${g} yes, finding ${f} no too small`);
    expect(w.gap(g).state).toBe("approved");
    expect(w.gap(f).state).toBe("declined");
  });

  test("a need named in the same text is still met", () => {
    const { w, id } = reported();
    addOwnerNeed(w.store, {
      card: "MOX-9",
      what: "needs a key",
      env: null,
      machine: "hq",
      project: "p",
      by: "eng",
    });
    expect(unmetOwnerNeeds(w.store)).toHaveLength(1);
    answerFromOwnerText(w.store, `MOX-9 accept. finding ${id} yes`, { requireReplyWord: true });
    expect(unmetOwnerNeeds(w.store)).toHaveLength(0);
    expect(w.gap(id).state).toBe("approved");
  });
});
