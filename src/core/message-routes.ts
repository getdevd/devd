import { z } from "zod";
import type { MessageKind } from "./message-kinds.ts";

/**
 * The classes of a message, named for what the receiver must do. Each class has exactly one
 * handler, the only role that is pushed. Readers (digest, retro, metrics, audit) read stored rows
 * and are never woken.
 */
export const MessageClass = z.enum([
  "owner-decision",
  "owner-finding",
  "digest",
  "lead-action",
  "machine-fix",
  "record",
]);
export const MESSAGE_CLASSES: readonly MessageClass[] = MessageClass.options;
export type MessageClass = z.infer<typeof MessageClass>;

/** Who acts on a message of the class: a role, or none for a record. */
export type Handler = "em" | "ops" | "lead" | "none";

/** The kinds of a send between sessions and of a line the owner types. They have no class. */
export const SessionKind = z.enum(["session-ask", "session-tell", "session-answer", "owner-line"]);
export type SessionKind = z.infer<typeof SessionKind>;

/** A kind of devd's own code: every kind but the session kinds. */
export type ClassedKind = Exclude<MessageKind, SessionKind>;

export function isSessionKind(kind: MessageKind | null | undefined): kind is SessionKind {
  return SessionKind.safeParse(kind).success;
}

/**
 * Who a kind is stored for. `em`, `ops`, `lead` and `none` name a role (`none`: a record that no
 * one acts on). `sender-chosen` names no role: the send site picks the address, because the
 * recipient is a session known only at send time. A kind with that handler names why.
 */
export type KindHandler = Handler | "sender-chosen";

export type KindRoute =
  | { readonly handler: Handler; readonly action: string }
  | { readonly handler: "sender-chosen"; readonly action: string; readonly reason: string };

export const CLASS_HANDLER: Readonly<Record<MessageClass, Handler>> = {
  "owner-decision": "em",
  "owner-finding": "em",
  digest: "em",
  "lead-action": "lead",
  "machine-fix": "ops",
  record: "none",
};

/** The two classes a session at em may name with `--kind`: the owner's window takes only these. */
const OWNER_CLASSES: readonly MessageClass[] = ["owner-decision", "owner-finding"];

function isMessageClass(v: unknown): v is MessageClass {
  return MessageClass.safeParse(v).success;
}

export function isOwnerClass(v: unknown): v is MessageClass {
  return isMessageClass(v) && OWNER_CLASSES.includes(v);
}

/**
 * The class of each kind of message that devd's own code sends. It decides what reaches the
 * owner's window and how the operator split moves a message. A session kind has no class.
 */
export const KIND_CLASS: Readonly<Record<ClassedKind, MessageClass>> = {
  "ask-auto-answered": "machine-fix",
  "ask-escalated": "machine-fix",
  "audit-ask-unanswered": "machine-fix",
  "audit-ask-unanswered-lead": "machine-fix",
  "audit-ask-unanswered-em": "machine-fix",
  "audit-blocked-no-ask": "machine-fix",
  "audit-blocked-no-ask-lead": "machine-fix",
  "audit-blocked-no-ask-em": "machine-fix",
  "audit-idle-slot": "machine-fix",
  "audit-idle-slot-lead": "machine-fix",
  "audit-idle-slot-em": "machine-fix",
  "audit-long-wait": "machine-fix",
  "audit-long-wait-lead": "machine-fix",
  "audit-long-wait-em": "machine-fix",
  "audit-owner-need-open": "machine-fix",
  "audit-owner-need-open-lead": "machine-fix",
  "audit-owner-need-open-em": "machine-fix",
  "audit-ready-no-engineer": "machine-fix",
  "audit-ready-no-engineer-lead": "machine-fix",
  "audit-ready-no-engineer-em": "machine-fix",
  "audit-retry-loop": "machine-fix",
  "audit-retry-loop-lead": "machine-fix",
  "audit-retry-loop-em": "machine-fix",
  "audit-stale-message": "machine-fix",
  "audit-stale-message-lead": "machine-fix",
  "audit-stale-message-em": "machine-fix",
  "audit-triage": "machine-fix",
  "audit-triage-lead": "machine-fix",
  "audit-triage-em": "machine-fix",
  "block-decision": "lead-action",
  "blocker-em": "owner-finding",
  "blocker-tl": "lead-action",
  "bun-pin-drift": "machine-fix",
  "card-done-notice": "record",
  "card-failed": "machine-fix",
  "card-landed": "record",
  "card-proposal": "machine-fix",
  "card-proposal-accepted": "lead-action",
  "card-proposal-rejected": "lead-action",
  "card-proposal-spec-failed": "machine-fix",
  "card-ready": "lead-action",
  "card-reread": "lead-action",
  "card-stale-in-progress": "record",
  "card-unknown-blocker": "machine-fix",
  "ci-failed": "lead-action",
  "cloud-vm-stop-failed": "machine-fix",
  "cloud-vm-stopped": "machine-fix",
  "cloud-vm-unlisted": "machine-fix",
  "config-changed": "machine-fix",
  "config-recorded": "record",
  "db-check-failed": "machine-fix",
  "decision-changed": "machine-fix",
  "decision-changed-lead": "machine-fix",
  "decision-changed-em": "machine-fix",
  "decisions-review": "machine-fix",
  "digest-due": "digest",
  "disk-low": "machine-fix",
  "draft-refused": "machine-fix",
  "draft-refused-lead": "machine-fix",
  "draft-refused-em": "machine-fix",
  "engineer-context-limit": "lead-action",
  "engineer-ended-blocked": "machine-fix",
  "engineer-ended-done": "record",
  "engineer-ended-other": "record",
  "engineer-idle-ask": "lead-action",
  "engineer-no-progress": "lead-action",
  "engineer-started": "record",
  "finding-reported": "machine-fix",
  followup: "lead-action",
  "followup-unanswered": "machine-fix",
  "free-slot-ready-card": "machine-fix",
  "gap-approved": "machine-fix",
  "gap-reopened": "machine-fix",
  "groom-exit-em": "machine-fix",
  "groom-exit-tl": "lead-action",
  "gap-reported": "machine-fix",
  "hosts-refused": "machine-fix",
  "hosts-refused-lead": "machine-fix",
  "hosts-refused-em": "machine-fix",
  "idle-stop-ask": "lead-action",
  "idle-wake": "machine-fix",
  "launch-stopped": "machine-fix",
  "level-down": "machine-fix",
  "level-down-lead": "machine-fix",
  "level-down-em": "machine-fix",
  "login-missing": "machine-fix",
  "machine-idle": "machine-fix",
  "machine-needs-sudo": "machine-fix",
  "machine-power": "machine-fix",
  "matrix-closed": "machine-fix",
  "memory-low": "machine-fix",
  "memory-oom": "machine-fix",
  "milestone-empty": "machine-fix",
  "outside-blocker": "machine-fix",
  "owner-ask-default": "machine-fix",
  "owner-decisions-open": "owner-decision",
  "owner-need-met": "machine-fix",
  "owner-need-new": "machine-fix",
  "owner-need-unmet": "machine-fix",
  "owner-push-backlog": "digest",
  "owner-reminder": "digest",
  "page-publish": "digest",
  "park-expired": "machine-fix",
  "pmv-cannot-judge": "machine-fix",
  "pmv-parked-fail": "machine-fix",
  "pmv-round-cap": "machine-fix",
  "pointer-exhausted": "machine-fix",
  "pointer-exhausted-lead": "machine-fix",
  "pointer-exhausted-em": "machine-fix",
  "preflight-died": "machine-fix",
  "price-stale": "machine-fix",
  "prompt-stalled": "machine-fix",
  "proposal-waiting-30m": "machine-fix",
  "proposal-waiting-60m": "machine-fix",
  "ready-low": "machine-fix",
  "release-count": "machine-fix",
  "release-due": "machine-fix",
  "release-finished": "machine-fix",
  "release-stopped": "machine-fix",
  "resume-gave-up": "machine-fix",
  "retro-no-fix": "machine-fix",
  "retro-no-project": "machine-fix",
  "retro-return": "machine-fix",
  "retro-start-ask": "machine-fix",
  "retro-summary": "machine-fix",
  "review-fallback": "machine-fix",
  "round-signal": "machine-fix",
  "scope-hold": "machine-fix",
  "session-crash": "machine-fix",
  "session-crash-lead": "machine-fix",
  "session-crash-em": "machine-fix",
  "session-nudge": "machine-fix",
  "session-resume-cap": "machine-fix",
  "session-resume-cap-lead": "machine-fix",
  "session-resume-cap-em": "machine-fix",
  "session-resume-rate": "machine-fix",
  "session-resume-rate-lead": "machine-fix",
  "session-resume-rate-em": "machine-fix",
  "session-stuck": "machine-fix",
  "session-stuck-lead": "machine-fix",
  "session-stuck-em": "machine-fix",
  "spec-cap-ask": "machine-fix",
  "spec-cap-digest": "machine-fix",
  "spec-cap-notice": "machine-fix",
  "spec-cap-notice-lead": "machine-fix",
  "spec-cap-notice-em": "machine-fix",
  "spend-cap-card": "machine-fix",
  "spend-cap-owner": "machine-fix",
  "spend-day-cap": "machine-fix",
  "tick-error-run": "machine-fix",
  "tick-flag": "machine-fix",
  "tick-flag-lead": "machine-fix",
  "tick-flag-em": "machine-fix",
  "tick-notice-cap": "machine-fix",
  "tick-paused": "machine-fix",
  "tick-stale": "machine-fix",
  "tl-handoff-notice": "lead-action",
  "tl-restart-failed": "machine-fix",
  "tl-restarted": "machine-fix",
  "tracker-outage": "machine-fix",
  "unanswered-digest": "machine-fix",
  "unread-after-wake": "machine-fix",
  "unread-after-wake-lead": "machine-fix",
  "unread-after-wake-em": "machine-fix",
  "verifier-stuck": "machine-fix",
  "verify-edit-handoff": "lead-action",
  "verify-reset-ask": "machine-fix",
  "verify-reset-cause-ask": "machine-fix",
  "verify-stalled": "machine-fix",
  "verify-stalled-lead": "machine-fix",
  "verify-stalled-em": "machine-fix",
  "wait-cleared": "machine-fix",
  "wait-cleared-lead": "machine-fix",
  "wait-cleared-em": "machine-fix",
  "wait-ended": "machine-fix",
  "waiting-wake": "machine-fix",
  "wake-capped": "machine-fix",
  "wake-capped-lead": "machine-fix",
  "wake-capped-em": "machine-fix",
  "worker-disk-full": "machine-fix",
  "worktree-gone": "machine-fix",
  "worktree-gone-lead": "machine-fix",
  "worktree-gone-em": "machine-fix",
};

/**
 * What each kind does. `handler` is who gets the message, `action` is the one sentence that names
 * the command the handler runs or the question it answers, and `record` for a handler of `none`.
 * The type makes the table complete: a kind with no entry does not compile. The store applies it
 * at every write. A record is stored as read and starts no model turn.
 */
export const KIND_ROUTE: Readonly<Record<MessageKind, KindRoute>> = {
  "ask-auto-answered": {
    handler: "sender-chosen",
    action: "devd inbox then read the answer and go on",
    reason: "the answer goes to the asker, who is any session",
  },
  "ask-escalated": { handler: "ops", action: "devd answer the escalated ask" },
  "audit-ask-unanswered": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-ask-unanswered-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-ask-unanswered-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-blocked-no-ask": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-blocked-no-ask-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-blocked-no-ask-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-idle-slot": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-idle-slot-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-idle-slot-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-long-wait": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-long-wait-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-long-wait-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-owner-need-open": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-owner-need-open-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-owner-need-open-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-ready-no-engineer": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-ready-no-engineer-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-ready-no-engineer-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-retry-loop": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-retry-loop-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-retry-loop-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-stale-message": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-stale-message-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-stale-message-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-triage": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-triage-lead": {
    handler: "lead",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "audit-triage-em": {
    handler: "ops",
    action: "devd inbox then act on the finding, or devd ack it with a reason",
  },
  "block-decision": {
    handler: "sender-chosen",
    action: "devd inbox then read the decision and answer the open ask, or leave it to the decider",
    reason:
      "the note goes to the tech lead of the ask, or to the chief of staff when the decision grants what only the owner may give",
  },
  "blocker-em": {
    handler: "em",
    action: "devd blocker show the blocker, then clear it or run devd ask owner",
  },
  "blocker-tl": {
    handler: "lead",
    action: "devd blocker show the blocker, then clear it or run devd ask em",
  },
  "bun-pin-drift": {
    handler: "ops",
    action: "devd followup add the Bun pin drift, or fix the pin",
  },
  "card-done-notice": { handler: "none", action: "record" },
  "card-failed": {
    handler: "ops",
    action: "devd card show the failed card and decide the next step",
  },
  "card-landed": { handler: "none", action: "record" },
  "card-proposal": {
    handler: "lead",
    action: "devd card propose answer: accept or reject the proposed card text",
  },
  "card-proposal-accepted": {
    handler: "sender-chosen",
    action: "devd inbox then continue on the accepted card text",
    reason: "the answer goes to the Engineer that proposed the card text",
  },
  "card-proposal-rejected": {
    handler: "sender-chosen",
    action: "devd inbox then read why the card text was rejected",
    reason: "the answer goes to the Engineer that proposed the card text",
  },
  "card-proposal-spec-failed": {
    handler: "lead",
    action: "devd card propose fix the proposal text so that spec review passes",
  },
  "card-ready": {
    handler: "lead",
    action: "devd spawn an Engineer for the ready card, or say why it waits",
  },
  "card-reread": {
    handler: "sender-chosen",
    action: "devd card show the card text that changed and continue on it",
    reason: "the notice goes to the Engineer of the card",
  },
  "card-stale-in-progress": { handler: "none", action: "record" },
  "card-unknown-blocker": {
    handler: "ops",
    action: "devd blocker show the blocker that has no known cause",
  },
  "ci-failed": {
    handler: "sender-chosen",
    action: "devd ship read the failed log, then fix the code or rerun the check",
    reason: "the notice goes to the Engineer of the card",
  },
  "cloud-vm-stop-failed": {
    handler: "ops",
    action: "devd machine list the machine and stop it by hand",
  },
  "cloud-vm-stopped": { handler: "ops", action: "devd ack the line; the idle machine was stopped" },
  "cloud-vm-unlisted": {
    handler: "ops",
    action: "devd machine list the machines and check the unlisted one",
  },
  "config-changed": {
    handler: "ops",
    action: "devd config show the changed setting and check that it is right",
  },
  "config-recorded": { handler: "none", action: "record" },
  "db-check-failed": {
    handler: "ops",
    action: "devd hq-store check the store and repair the failed check",
  },
  "decision-changed": {
    handler: "sender-chosen",
    action: "devd decision show the changed decision and follow it",
    reason: "the notice goes to each session that a decision change reaches",
  },
  "decision-changed-lead": {
    handler: "lead",
    action: "devd decision show the changed decision and follow it",
  },
  "decision-changed-em": {
    handler: "ops",
    action: "devd decision show the changed decision and follow it",
  },
  "decisions-review": {
    handler: "ops",
    action: "devd decision list then review each decision that changed",
  },
  "digest-due": { handler: "em", action: "devd digest write the digest and send it to the owner" },
  "disk-low": { handler: "ops", action: "devd machine free disk on the host that is low" },
  "draft-refused": { handler: "ops", action: "devd pane show the unsent draft and clear it" },
  "draft-refused-lead": { handler: "lead", action: "devd pane show the unsent draft and clear it" },
  "draft-refused-em": { handler: "ops", action: "devd pane show the unsent draft and clear it" },
  "engineer-context-limit": {
    handler: "lead",
    action: "devd resume the Engineer with a fresh context, or hand the card on",
  },
  "engineer-ended-blocked": {
    handler: "lead",
    action: "devd inbox then read the block and answer it with devd tell",
  },
  "engineer-ended-done": { handler: "none", action: "record" },
  "engineer-ended-other": { handler: "none", action: "record" },
  "engineer-idle-ask": {
    handler: "lead",
    action: "devd tell the idle Engineer the answer to its ask",
  },
  "engineer-no-progress": {
    handler: "lead",
    action: "devd tell the Engineer what to do, or stop it with devd stop",
  },
  "engineer-started": { handler: "none", action: "record" },
  "finding-reported": {
    handler: "ops",
    action: "devd gap list then handle the finding that was reported",
  },
  followup: { handler: "lead", action: "devd followup list then take or close the follow-up" },
  "followup-unanswered": {
    handler: "ops",
    action: "devd followup list then answer the follow-up that waits",
  },
  "free-slot-ready-card": {
    handler: "lead",
    action: "devd spawn an Engineer for a ready card, or say why none starts",
  },
  "gap-approved": { handler: "ops", action: "devd gap list then continue with the approved gap" },
  "gap-reopened": { handler: "ops", action: "devd gap list then handle the reopened gap" },
  "gap-reported": { handler: "ops", action: "devd gap list then handle the new gap" },
  "groom-exit-em": {
    handler: "ops",
    action: "devd answer the question about the goal of the card",
  },
  "groom-exit-tl": {
    handler: "lead",
    action:
      "devd card edit the card or split it, or ask the owner for the edit, as the message says",
  },
  "hosts-refused": { handler: "ops", action: "devd resume the session after you fix the hosts" },
  "hosts-refused-lead": {
    handler: "lead",
    action: "devd resume the session after you fix the hosts",
  },
  "hosts-refused-em": { handler: "ops", action: "devd resume the session after you fix the hosts" },
  "idle-stop-ask": { handler: "lead", action: "devd answer whether the idle session may stop" },
  "idle-wake": { handler: "ops", action: "devd tell the idle session what to do next" },
  "launch-stopped": {
    handler: "lead",
    action: "devd spawn the Engineer by hand after you fix the launch error",
  },
  "level-down": { handler: "ops", action: "devd ack the line; a level of the chain is down" },
  "level-down-lead": { handler: "lead", action: "devd ack the line; a level of the chain is down" },
  "level-down-em": { handler: "ops", action: "devd ack the line; a level of the chain is down" },
  "login-missing": { handler: "ops", action: "devd machine login the host whose login is missing" },
  "machine-idle": { handler: "ops", action: "devd machine stop the idle machine, or keep it" },
  "machine-needs-sudo": {
    handler: "ops",
    action: "devd machine setup the host after the owner gives sudo",
  },
  "machine-power": {
    handler: "ops",
    action: "devd machine list the power state and act on the change",
  },
  "matrix-closed": {
    handler: "lead",
    action: "devd ack the line after you read the matrix result",
  },
  "memory-low": {
    handler: "ops",
    action: "devd machine show the memory use and free memory on the host",
  },
  "memory-oom": {
    handler: "ops",
    action: "devd machine show the memory use and find the process that was killed",
  },
  "milestone-empty": {
    handler: "ops",
    action: "devd milestone set the next milestone for the project",
  },
  "outside-blocker": {
    handler: "ops",
    action: "devd blocker show the outside blocker and ask the owner",
  },
  "owner-ask-default": {
    handler: "sender-chosen",
    action: "devd inbox then read the default that was taken and go on",
    reason: "the default goes to the asker, who is any session",
  },
  "owner-decisions-open": {
    handler: "em",
    action: "devd ask owner the open decisions, or decide them",
  },
  "owner-line": {
    handler: "sender-chosen",
    action: "devd inbox then read the line of the owner and act on it",
    reason: "the line goes to the address the owner gave",
  },
  "owner-need-met": {
    handler: "lead",
    action: "devd resume the card that waited for the owner need",
  },
  "owner-need-new": {
    handler: "ops",
    action: "devd owner-need list then tell the owner what is needed",
  },
  "owner-need-unmet": {
    handler: "ops",
    action: "devd owner-need list then remind the owner of the need",
  },
  "owner-push-backlog": {
    handler: "em",
    action: "devd messages list the owner messages that wait and clear them",
  },
  "owner-reminder": {
    handler: "em",
    action: "devd messages list the owner messages that wait and clear them",
  },
  "page-publish": {
    handler: "em",
    action: "devd inbox then publish the digest page file unchanged as a private artifact",
  },
  "park-expired": {
    handler: "ops",
    action: "devd tell the Engineer to continue, or park the card again",
  },
  "pmv-cannot-judge": {
    handler: "lead",
    action: "devd pmv reopen the check, fix the criterion, or waive it",
  },
  "pmv-parked-fail": {
    handler: "lead",
    action: "devd pmv reopen the card after you lift the park",
  },
  "pmv-round-cap": {
    handler: "lead",
    action: "devd pmv waive a criterion, rewrite the check, or split the card",
  },
  "pointer-exhausted": {
    handler: "ops",
    action: "devd inbox then read the message that stayed unacked",
  },
  "pointer-exhausted-lead": {
    handler: "lead",
    action: "devd inbox then read the message that stayed unacked",
  },
  "pointer-exhausted-em": {
    handler: "ops",
    action: "devd inbox then read the message that stayed unacked",
  },
  "preflight-died": {
    handler: "lead",
    action: "devd tell the Engineer how to make the check finish",
  },
  "price-stale": { handler: "ops", action: "devd prices update the stale prices" },
  "prompt-stalled": { handler: "ops", action: "devd pane show the stalled prompt and answer it" },
  "proposal-waiting-30m": {
    handler: "lead",
    action: "devd card accept the proposal, or devd card reject it",
  },
  "proposal-waiting-60m": {
    handler: "ops",
    action: "devd tell the team lead to answer the proposal",
  },
  "ready-low": {
    handler: "lead",
    action: "devd card create cards for the ready list, or say why none fits",
  },
  "release-count": {
    handler: "ops",
    action: "devd release start the release when the count is high enough",
  },
  "release-due": { handler: "lead", action: "devd release start the release, or say why it waits" },
  "release-finished": { handler: "ops", action: "devd ack the line; the release ended" },
  "release-stopped": {
    handler: "ops",
    action: "devd release show why the release stopped and restart it",
  },
  "resume-gave-up": {
    handler: "ops",
    action: "devd resume the session by hand after you fix the worktree",
  },
  "retro-no-fix": {
    handler: "ops",
    action: "devd retro read the findings and decide the fix by hand",
  },
  "retro-no-project": {
    handler: "ops",
    action: "devd config set retro.fix_project to the project for the fix cards",
  },
  "retro-return": {
    handler: "sender-chosen",
    action: "devd inbox then fix the proposal as the findings say",
    reason: "the findings go to the solver session of the problem",
  },
  "retro-start-ask": {
    handler: "ops",
    action: "Should the retro card that changes a role or a table of the store start?",
  },
  "retro-summary": {
    handler: "ops",
    action: "devd retro read the summary and file the follow-ups",
  },
  "review-fallback": {
    handler: "ops",
    action: "devd review show why the review used the fallback model",
  },
  "round-signal": { handler: "lead", action: "devd ack the line after you read the round count" },
  "scope-hold": {
    handler: "lead",
    action: "devd tell the Engineer the file list, or devd card propose a wider one",
  },
  "session-answer": {
    handler: "sender-chosen",
    action: "devd inbox then read the answer and go on",
    reason: "the answer goes to the asker",
  },
  "session-ask": {
    handler: "sender-chosen",
    action: "devd answer the question that a session asked",
    reason: "the ask goes to the address the sender gave",
  },
  "session-crash": { handler: "ops", action: "devd resume the session that crashed" },
  "session-crash-lead": { handler: "lead", action: "devd resume the session that crashed" },
  "session-crash-em": { handler: "ops", action: "devd resume the session that crashed" },
  "session-nudge": {
    handler: "sender-chosen",
    action: "devd inbox then continue the work",
    reason: "the nudge goes to the session that stalled",
  },
  "session-resume-cap": { handler: "ops", action: "devd resume the session by hand" },
  "session-resume-cap-lead": { handler: "lead", action: "devd resume the session by hand" },
  "session-resume-cap-em": { handler: "ops", action: "devd resume the session by hand" },
  "session-resume-rate": { handler: "ops", action: "devd resume the session when the rate allows" },
  "session-resume-rate-lead": {
    handler: "lead",
    action: "devd resume the session when the rate allows",
  },
  "session-resume-rate-em": {
    handler: "ops",
    action: "devd resume the session when the rate allows",
  },
  "session-stuck": { handler: "ops", action: "devd session show the stuck session and unstick it" },
  "session-stuck-lead": {
    handler: "lead",
    action: "devd session show the stuck session and unstick it",
  },
  "session-stuck-em": {
    handler: "ops",
    action: "devd session show the stuck session and unstick it",
  },
  "session-tell": {
    handler: "sender-chosen",
    action: "devd inbox then read the line and act on it",
    reason: "the line goes to the address the sender gave",
  },
  "spec-cap-ask": {
    handler: "ops",
    action: "devd review raise-cap, or tell the Engineer to change the card text",
  },
  "spec-cap-digest": {
    handler: "ops",
    action: "devd review raise-cap, or tell the Engineer to change the card text",
  },
  "spec-cap-notice": {
    handler: "ops",
    action: "devd review raise-cap, or tell the Engineer to change the card text",
  },
  "spec-cap-notice-lead": {
    handler: "lead",
    action: "devd review raise-cap, or tell the Engineer to change the card text",
  },
  "spec-cap-notice-em": {
    handler: "ops",
    action: "devd review raise-cap, or tell the Engineer to change the card text",
  },
  "spend-cap-card": {
    handler: "lead",
    action: "devd spend show the card spend, then raise the cap or stop the card",
  },
  "spend-cap-owner": {
    handler: "ops",
    action: "devd spend show the spend and ask the owner for a higher cap",
  },
  "spend-day-cap": {
    handler: "ops",
    action: "devd spend show the day spend and ask the owner for a higher cap",
  },
  "tick-error-run": { handler: "ops", action: "devd tick show the error and fix the cause" },
  "tick-flag": { handler: "ops", action: "devd inbox then act on the flag that the tick raised" },
  "tick-flag-lead": {
    handler: "lead",
    action: "devd inbox then act on the flag that the tick raised",
  },
  "tick-flag-em": {
    handler: "ops",
    action: "devd inbox then act on the flag that the tick raised",
  },
  "tick-notice-cap": {
    handler: "ops",
    action: "devd tick show the held notices and clear the cause",
  },
  "tick-paused": { handler: "ops", action: "devd tick resume the tick after you fix the cause" },
  "tick-stale": {
    handler: "ops",
    action: "devd tick show why the tick did not run and restart it",
  },
  "tl-handoff-notice": {
    handler: "lead",
    action: "devd inbox then read the handoff and continue the work",
  },
  "tl-restart-failed": { handler: "ops", action: "devd resume the team lead session by hand" },
  "tl-restarted": { handler: "ops", action: "devd ack the line; the team lead was restarted" },
  "tracker-outage": {
    handler: "ops",
    action: "devd tracker show the outage and wait for the tracker",
  },
  "unanswered-digest": { handler: "ops", action: "devd inbox then answer each request that waits" },
  "unread-after-wake": {
    handler: "ops",
    action: "devd inbox then read the message that stayed unread",
  },
  "unread-after-wake-lead": {
    handler: "lead",
    action: "devd inbox then read the message that stayed unread",
  },
  "unread-after-wake-em": {
    handler: "ops",
    action: "devd inbox then read the message that stayed unread",
  },
  "verifier-stuck": {
    handler: "ops",
    action: "devd pmv show the stuck verifier and reopen the check",
  },
  "verify-edit-handoff": {
    handler: "sender-chosen",
    action: "devd verify continue after you read the handoff file",
    reason: "the notice goes to the Engineer of the card",
  },
  "verify-reset-ask": {
    handler: "ops",
    action: "devd answer whether the verify reset may go ahead",
  },
  "verify-reset-cause-ask": {
    handler: "sender-chosen",
    action: "devd answer the cause of the verify failure",
    reason: "the question goes to the Engineer of the card",
  },
  "verify-stalled": { handler: "ops", action: "devd verify show why verify has made no progress" },
  "verify-stalled-lead": {
    handler: "lead",
    action: "devd verify show why verify has made no progress",
  },
  "verify-stalled-em": {
    handler: "ops",
    action: "devd verify show why verify has made no progress",
  },
  "wait-cleared": {
    handler: "sender-chosen",
    action: "devd inbox then continue the work that waited",
    reason: "the notice goes to an Engineer or another session that owns the wait",
  },
  "wait-cleared-lead": {
    handler: "lead",
    action: "devd inbox then continue the work that waited",
  },
  "wait-cleared-em": {
    handler: "ops",
    action: "devd inbox then continue the work that waited",
  },
  "wait-ended": {
    handler: "sender-chosen",
    action: "devd waiting again, or continue the work that waited",
    reason: "the notice goes to the session whose wait ended",
  },
  "waiting-wake": {
    handler: "ops",
    action: "devd waiting show the wait and decide whether it may go on",
  },
  "wake-capped": { handler: "ops", action: "devd wakes show the wakes and lift the cap" },
  "wake-capped-lead": { handler: "lead", action: "devd wakes show the wakes and lift the cap" },
  "wake-capped-em": { handler: "ops", action: "devd wakes show the wakes and lift the cap" },
  "worker-disk-full": {
    handler: "ops",
    action: "devd machine free disk on the worker that is full",
  },
  "worktree-gone": { handler: "ops", action: "devd worktree restore the worktree of the session" },
  "worktree-gone-lead": {
    handler: "lead",
    action: "devd worktree restore the worktree of the session",
  },
  "worktree-gone-em": {
    handler: "ops",
    action: "devd worktree restore the worktree of the session",
  },
};

/** The class of a kind: none for a session kind. */
export function classOfKind(kind: MessageKind): MessageClass | null {
  return isSessionKind(kind) ? null : KIND_CLASS[kind];
}

/** The class of a stored row: the one it names, else its kind's, else none. */
export function classOf(m: {
  readonly message_kind?: MessageKind | null | undefined;
  readonly message_class?: string | null | undefined;
}): MessageClass | null {
  const named = MessageClass.safeParse(m.message_class);
  if (named.success) return named.data;
  return m.message_kind === null || m.message_kind === undefined
    ? null
    : classOfKind(m.message_kind);
}

/** The handler of a stored row: its class when set, else its kind's class, else by sender. */
export function handlerOf(m: {
  readonly from_addr: string;
  readonly message_kind?: MessageKind | null | undefined;
  readonly message_class?: string | null | undefined;
}): Handler {
  const named = MessageClass.safeParse(m.message_class);
  if (named.success) return CLASS_HANDLER[named.data];
  const byKind = classOf(m);
  if (byKind !== null) return CLASS_HANDLER[byKind];
  return m.from_addr === "owner" ? "em" : "ops";
}

/**
 * True when the table routes the row to em, which is the only case that types a pointer or wake
 * line into the em pane. A reply (the store moves only an exempt reply to em) and a line from the
 * owner reach em; every other row follows its class.
 */
export function routedToEm(m: {
  readonly from_addr: string;
  readonly reply_to?: number | null | undefined;
  readonly message_kind?: MessageKind | null | undefined;
  readonly message_class?: string | null | undefined;
}): boolean {
  if (classOf(m) !== null) return handlerOf(m) === "em";
  return m.from_addr === "owner" || (m.reply_to ?? null) !== null;
}
