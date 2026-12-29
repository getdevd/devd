/** The send sites of `src/core` outside the store: decisions, gaps, machine needs, owner needs. */
import { FakeClock } from "../../../src/core/clock.ts";
import { sendDecisionChanges } from "../../../src/core/decisions.ts";
import { recordAnswer } from "../../../src/core/gap.ts";
import { recordMachineChecks } from "../../../src/core/needs.ts";
import { noticeOwnerOfOpenDecisions } from "../../../src/core/open-decision-notice.ts";
import { addOwnerNeed, answerNeedsFromOwnerText } from "../../../src/core/owner-need.ts";
import type { Row, Site } from "./kit.ts";
import { addSession, NOW } from "./kit.ts";
import { fileStore, ranOn } from "./tick-kit.ts";

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

const need = (card: string) => ({
  card,
  what: `free text of ${card}`,
  env: null,
  machine: "hq",
  project: "p",
  by: "eng",
});

export const CORE_SITES: Site[] = [
  {
    id: "core/decisions.ts:sendDecisionChanges:decision-changed,decision-changed-em,decision-changed-lead",
    rows: [
      { kind: "decision-changed-em", to: "em", state: "pending" },
      { kind: "decision-changed-lead", to: "tl:p", state: "pending" },
      { kind: "decision-changed", to: "eng:A-1", state: "pending" },
    ],
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      addSession(store, { n: 1, name: "tl:p", role: "tl", card_id: null, project: "p" });
      addSession(store, { n: 2, name: "eng:A-1", card_id: "A-1", project: "p" });
      return ranOn(store, () =>
        sendDecisionChanges(store, [
          { op: "added", id: "D1", text: "use the table", scope: null },
          { op: "added", id: "D2", text: "build it small", scope: "engineer" },
        ]),
      );
    },
  },
  {
    id: "core/gap.ts:recordAnswer:gap-approved",
    rows: row("gap-approved", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      const id = store.saveGap({
        project: "p",
        cause_kind: "credential",
        resource: "key",
        state: "reported",
        cards: ["A-1", "B-1"],
        count_at_report: 2,
        waiting_at: null,
        landed_at: null,
      });
      const gap = store.listGaps().find((g) => g.id === id);
      if (gap === undefined) throw new Error("no gap");
      return ranOn(store, () => recordAnswer(store, gap, "approve", "owner", "yes", null));
    },
  },
  {
    id: "core/needs.ts:recordMachineChecks:machine-needs-sudo",
    rows: row("machine-needs-sudo", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      store.addMachineNeed("jq", "apt install jq", "which jq", "all", true);
      return ranOn(store, () => recordMachineChecks(store, "w1", [{ name: "jq", has: false }]));
    },
  },
  {
    id: "core/open-decision-notice.ts:noticeOwnerOfOpenDecisions:owner-decisions-open",
    rows: row("owner-decisions-open", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      const description =
        "## Open decisions\n\nO1 | who: owner | topic: the price | needed: a number\n";
      return ranOn(store, () =>
        noticeOwnerOfOpenDecisions(store, [{ id: "A-1", milestone: "M1", description }]),
      );
    },
  },
  {
    id: "core/owner-need.ts:answerCard:owner-need-unmet",
    rows: row("owner-need-unmet", "em"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      addOwnerNeed(store, need("A-1"));
      addOwnerNeed(store, { ...need("A-1"), what: "a second thing" });
      return ranOn(store, () => answerNeedsFromOwnerText(store, "A-1 is done"));
    },
  },
  {
    id: "core/owner-need.ts:closeOwnerRequests:owner-line",
    rows: row("owner-line", "eng:A-1"),
    run: () => {
      const store = fileStore(new FakeClock(NOW));
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:A-1",
        to: "owner",
        text: "may A-1 spend 5 dollars?",
        class: "money",
        card_id: "A-1",
      });
      return ranOn(store, () =>
        answerNeedsFromOwnerText(store, "A-1 yes", { requireReplyWord: true }),
      );
    },
  },
];
