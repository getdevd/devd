/** The send sites inside the store: each stores one row, so each is run by its own method. */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { MessageKind } from "../../../src/core/message-kinds.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../tmp.ts";
import { addSession, ID, memoryStore, NOW, type Row, type Site } from "./kit.ts";

const ENG = ID(1);
const TL = ID(2);

/** A site that is one call on a fresh store. */
function onStore(
  id: string,
  rows: Site["rows"],
  call: (store: Store, clock: FakeClock) => void,
  setup: (store: Store, clock: FakeClock) => void = () => {},
): Site {
  return {
    id,
    rows,
    run: () => {
      const clock = new FakeClock(NOW);
      const store = memoryStore(clock);
      setup(store, clock);
      const after = store.maxMessageId();
      call(store, clock);
      return { store, after };
    },
  };
}

/**
 * A notice that goes to a team lead or to the EM: one kind per role. The call runs once for a
 * session whose parent is a team lead, and once for one whose parent is the EM.
 */
function bothRoles(
  site: string,
  base: string,
  call: (store: Store, session: string, to: string) => void,
  setup: (store: Store, clock: FakeClock) => void = () => {},
): Site {
  const lead = `${base}-lead`;
  const em = `${base}-em`;
  return {
    id: `${site}:${em},${lead}`,
    rows: [
      { kind: lead, to: "tl:p", state: "pending" },
      { kind: em, to: "em", state: "pending" },
    ],
    run: () => {
      const clock = new FakeClock(NOW);
      const store = memoryStore(clock);
      setup(store, clock);
      const after = store.maxMessageId();
      call(store, ENG, "tl:p");
      call(store, ID(3), "em");
      return { store, after };
    },
  };
}

const pending = (kind: MessageKind, to: string): Row[] => [{ kind, to, state: "pending" }];

export const STORE_SITES: Site[] = [
  onStore(
    "core/store.ts:setReplyWait:session-ask",
    [{ kind: "session-ask", to: "tl:p", state: "pending" }],
    (s) => {
      s.setReplyWait(ENG, "tl:p", "TL answer", null);
    },
    (s) => {
      addSession(s, { n: 1, name: "eng:A-1", card_id: "A-1" });
    },
  ),
  bothRoles("core/store.ts:recordCrashTell", "session-crash", (s, id, to) =>
    s.recordCrashTell(id, to, "eng:A-1 crashed"),
  ),
  bothRoles("core/store.ts:recordResumeCapTell", "session-resume-cap", (s, id, to) =>
    s.recordResumeCapTell(id, to, "used its resumes"),
  ),
  bothRoles("core/store.ts:recordResumeRateTell", "session-resume-rate", (s, id, to) =>
    s.recordResumeRateTell(id, to, "resumed too fast"),
  ),
  bothRoles("core/store.ts:recordWorktreeGoneTell", "worktree-gone", (s, id, to) =>
    s.recordWorktreeGoneTell(id, to, "worktree is gone"),
  ),
  bothRoles("core/store.ts:recordWakeCap", "wake-capped", (s, id, to) =>
    s.recordWakeCap(id, to, "woken too often"),
  ),
  bothRoles(
    "core/store.ts:recordUnreadTell",
    "unread-after-wake",
    (s, _id, to) => s.recordUnreadTell([to === "em" ? 2 : 1], to, "a message stayed unread"),
    (s) => {
      addSession(s, { n: 1, name: "eng:A-1", card_id: "A-1" });
      for (const text of ["look", "look again"])
        s.addMessage({ kind: "session-tell", type: "message", from: "tl:p", to: "eng:A-1", text });
      s.recordWake(ENG, [1]);
      s.recordWake(ENG, [2]);
    },
  ),
  onStore(
    "core/store.ts:recordWorktreeMissing:resume-gave-up",
    pending("resume-gave-up", "em"),
    (s) => s.recordWorktreeMissing(ENG, 1, "worktree missing", "gave up on eng:A-1"),
  ),
  onStore("core/store.ts:#stepFailed:tick-error-run", pending("tick-error-run", "em"), (s) =>
    s.recordTickStepRun("audit", "", "boom", 1),
  ),
  onStore(
    "core/store.ts:openOutage:tracker-outage",
    // A tell to the owner from devd's own code is stored at the EM.
    pending("tracker-outage", "em"),
    (s) => {
      s.openOutage("p", "the tracker is down");
    },
  ),
  onStore("core/store.ts:recordReadyTell:card-ready", pending("card-ready", "tl:p"), (s) => {
    s.recordReadyTell("p", "A-1", "A-1 is ready");
  }),
  onStore(
    "core/store.ts:recordFollowupTell:followup",
    pending("followup", "tl:p"),
    (s) => {
      s.recordFollowupTell("p", 1, "a follow-up waits");
    },
    (s) => {
      s.addFollowup("f", "A-1", "fix the thing");
    },
  ),
  onStore(
    "core/store.ts:recordFollowupTellDigest:followup",
    pending("followup", "tl:p"),
    (s) => {
      s.recordFollowupTellDigest("p", [{ id: 1, line: "fix the thing" }]);
    },
    (s) => {
      s.addFollowup("f", "A-1", "fix the thing");
    },
  ),
  onStore(
    "core/store.ts:recordFollowupOwnerTell:followup-unanswered",
    pending("followup-unanswered", "em"),
    (s) => {
      s.recordFollowupOwnerTell("p", 1, "nobody answered the follow-up");
    },
    (s) => {
      s.addFollowup("f", "A-1", "fix the thing");
      s.recordFollowupTell("p", 1, "a follow-up waits");
    },
  ),
  onStore(
    "core/store.ts:sendEmNotice:card-done-notice",
    [{ kind: "card-done-notice", to: "em", state: "record" }],
    (s) => {
      s.sendEmNotice("A-1");
    },
  ),
  onStore(
    "core/store.ts:endWait:wait-ended",
    pending("wait-ended", "eng:A-1"),
    (s, clock) => {
      clock.advance(120_000);
      s.endWait(ENG);
    },
    (s) => {
      addSession(s, { n: 1, name: "eng:A-1", card_id: "A-1" });
      s.setWait(ENG, "the tests run", 1);
    },
  ),
  onStore(
    "core/store.ts:resolveOwnerAsksByDefault:owner-ask-default",
    pending("owner-ask-default", "eng:A-1"),
    (s, clock) => {
      clock.advance(120_000);
      s.resolveOwnerAsksByDefault();
    },
    (s) => {
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:A-1",
        to: "owner",
        text: "which key?",
        owner_default: { text: "use key 1", timeout_ms: 60_000 },
      });
    },
  ),
  onStore(
    "core/store.ts:remindUnansweredEm:unanswered-digest",
    pending("unanswered-digest", "em"),
    (s, clock) => {
      clock.advance(3_600_000);
      s.remindUnansweredEm(5);
    },
    (s) => {
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:p",
        to: "em",
        text: "may I park A-1?",
      });
    },
  ),
  onStore(
    "core/store.ts:recordSessionExit:engineer-ended-done",
    [{ kind: "engineer-ended-done", to: "tl:p", state: "record" }],
    (s) => s.recordSessionExit(ENG, "done"),
    (s) => {
      addSession(s, { n: 1, name: "eng:A-1", card_id: "A-1" });
    },
  ),
  onStore(
    "core/store.ts:recordSessionExit:engineer-ended-other",
    [{ kind: "engineer-ended-other", to: "tl:p", state: "record" }],
    (s) => s.recordSessionExit(ENG, "idle"),
    (s) => {
      addSession(s, { n: 1, name: "eng:A-1", card_id: "A-1" });
    },
  ),
  onStore(
    "core/store.ts:recordSessionExit:engineer-ended-blocked",
    pending("engineer-ended-blocked", "tl:p"),
    (s) => s.recordSessionExit(ENG, "blocked"),
    (s) => {
      addSession(s, { n: 1, name: "eng:A-1", card_id: "A-1" });
      s.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "which key?" });
    },
  ),
  onStore(
    "core/store.ts:storeAutoReply:ask-auto-answered",
    pending("ask-auto-answered", "tl:p"),
    (s) => {
      s.storeAutoReply(1, "em", "use key 1", "the decision");
    },
    (s) => {
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:p",
        to: "em",
        text: "which key?",
      });
      s.claimAnswerBatch("em", [1], "2026-12-11", 10);
    },
  ),
  onStore(
    "core/store.ts:answerMessage:session-answer",
    pending("session-answer", "tl:p"),
    (s) => {
      s.answerMessage(1, "em", "use key 1");
    },
    (s) => {
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:p",
        to: "em",
        text: "which key?",
      });
    },
  ),
  onStore(
    "core/store.ts:nudgeIdle:session-nudge",
    pending("session-nudge", "eng:A-1"),
    (s, clock) => {
      clock.advance(10 * 60_000);
      s.nudgeIdle(ENG, ["eng:A-1", ENG], 2, "are you stuck?", 60_000);
    },
    (s, clock) => {
      addSession(s, { n: 1, name: "eng:A-1", card_id: "A-1" });
      s.setIdleSince(ENG, clock.now());
    },
  ),
  {
    // The exit of a blocked Engineer already tells the team lead, so the notice is sent only when
    // that row is gone: the setup removes it from a store on a file, then opens the store again.
    id: "core/store.ts:#noticeBlocked:tl-handoff-notice",
    rows: pending("tl-handoff-notice", TL),
    run: () => {
      const path = join(tempDir(), "devd.db");
      const first = Store.open(path, new FakeClock(NOW));
      if (!first.ok) throw new Error(first.error.kind);
      addSession(first.value, { n: 1, name: "eng:A-1", card_id: "A-1" });
      first.value.appendEvent("card.blocked", { card: "A-1", session: ENG, reason: "which key?" });
      first.value.recordSessionExit(ENG, "blocked");
      first.value.close();
      const raw = new Database(path);
      raw.run("DELETE FROM messages");
      raw.close();
      const again = Store.open(path, new FakeClock(NOW));
      if (!again.ok) throw new Error(again.error.kind);
      const store = again.value;
      addSession(store, { n: 2, name: "tl:p", role: "tl", project: "p", card_id: null });
      const after = store.maxMessageId();
      store.replayToTl(TL);
      return { store, after };
    },
  },
];
