import type { Config } from "../core/config.ts";
import { pushClassesFold } from "../core/folds/push-classes.ts";
import { inQuietHours } from "../core/quiet-hours.ts";
import type { MessageRow, Store } from "../core/store.ts";

const HISTORY_LABEL = "(before the current resume)";

/** A message created before the resume event of a valid continuation is history. */
function isHistory(m: MessageRow, continuation?: ResumeInstruction | null): boolean {
  return (
    continuation !== undefined &&
    continuation !== null &&
    // A resume not yet recorded has no timestamp: every pending message is older.
    (continuation.at === undefined || m.created_at < continuation.at)
  );
}

function listing(
  messages: readonly MessageRow[],
  continuation?: ResumeInstruction | null,
  ownerPush?: OwnerPush,
): string {
  return messages
    .map((m) => {
      const reply = m.reply_to === null ? "" : ` re ${m.reply_to}`;
      const label = isHistory(m, continuation) ? ` ${HISTORY_LABEL}` : "";
      const push = ownerPush?.(m) ?? wantsPush(m, undefined, false);
      const owner = m.to_addr === "owner" ? ` -> owner ${ownerNote(m, push)}` : "";
      return `- from ${m.from_addr}, id ${m.id}${reply}${label}:${owner} ${m.text}`;
    })
    .join("\n");
}

/** Whether the EM pushes a pending row to the owner's phone now. */
export type OwnerPush = (m: MessageRow) => boolean;

/** `wantsPush` with each row's stored class and the owner's quiet hours at `now`. */
export function ownerPushOf(store: Store, config: Partial<Config>, now: number): OwnerPush {
  const quiet = inQuietHours(config, now);
  const classes = store.fold(pushClassesFold);
  return (m) => wantsPush(m, classes.get(m.id), quiet);
}

/**
 * Whether the EM pushes a row to the owner's phone: an ask, or class or first word BLOCKED or
 * URGENT. In the owner's quiet hours only URGENT.
 */
function wantsPush(m: MessageRow, cls: unknown, quiet: boolean): boolean {
  const urgent = cls === "URGENT" || /^URGENT\b/.test(m.text);
  const blocked = cls === "BLOCKED" || /^BLOCKED\b/.test(m.text);
  return urgent || (!quiet && (m.type === "ask" || blocked));
}

/**
 * The note before a pending row to the owner, which the EM reads because devd has no owner
 * channel.
 */
export function ownerNote(m: MessageRow, push: boolean): string {
  const steps = ["devd has no owner channel; write this text in your reply"];
  if (push) steps.push("call PushNotification with its first line");
  if (m.type === "ask") steps.push(`relay the owner's answer with devd answer ${m.id} --as-owner`);
  return `[for the owner: ${steps.join("; ")}]`;
}

/** `at` is the epoch ms of the `session.resume` event; it orders against `created_at`. */
export type ResumeInstruction = {
  readonly actor: string;
  readonly instruction: string;
  readonly at?: number;
};

/** The verified instruction of this running attempt, if one was recorded. */
export function resumeInstruction(
  store: Store,
  session: string,
): ResumeInstruction | null | undefined {
  const row = store.getSession(session);
  if (row?.role !== "engineer" || row.status === "gone") return undefined;
  const events = store.sessionEvents(session);
  const event = events.filter((e) => e.kind === "session.resume").at(-1);
  if (event === undefined) return undefined;
  // An automatic resume records no continuation and is followed by a session.auto-resume
  // event; that is not an unresolved authority. A manual resume has no such event.
  if (
    !("continuation" in event.data) &&
    events.some((e) => e.kind === "session.auto-resume" && e.id > event.id)
  )
    return undefined;
  const value = event.data.continuation;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const actor = value.actor;
  const instruction = value.instruction;
  return typeof actor === "string" && typeof instruction === "string" && instruction.trim() !== ""
    ? { actor, instruction, at: event.at }
    : null;
}

/** Shared authority context for message delivery and inbox text. */
export function continuationLines(
  continuation?: ResumeInstruction | null,
  messages: readonly MessageRow[] = [],
): string[] {
  if (continuation === undefined) return [];
  if (continuation === null)
    return [
      "Authority for these pending instructions is unresolved; request a manager decision before acting on conflicting instructions.",
    ];
  return [
    `Current resume instruction (verified caller ${continuation.actor}): ${continuation.instruction}`,
    "Consider the pending messages alongside this instruction; request a manager decision if their authority is unclear.",
    ...(messages.some((m) => isHistory(m, continuation))
      ? [
          `Messages marked ${HISTORY_LABEL} are history: the current resume instruction takes precedence over them.`,
        ]
      : []),
  ];
}

/**
 * The refusal for a manual resume whose pending instructions have no valid continuation:
 * the same condition that makes `continuationLines` add the unresolved-authority line.
 * Null when it does not hold.
 */
export function unresolvedRefusal(
  messages: readonly MessageRow[],
  continuation: ResumeInstruction | null,
): string | null {
  if (continuation !== null || messages.length === 0) return null;
  const ids = messages.map((m) => m.id).join(", ");
  return `pending message${messages.length === 1 ? "" : "s"} ${ids} ha${messages.length === 1 ? "s" : "ve"} no valid resume instruction; resume with --message from the owner, the EM or the project TL, or ack the pending message${messages.length === 1 ? "" : "s"} first`;
}

/** The text that delivers pending messages to a session, with the ack instruction. */
export function deliveryText(
  messages: readonly MessageRow[],
  continuation?: ResumeInstruction | null,
  ownerPush?: OwnerPush,
  acknowledgement: "before-action" | "after-action" | "at-wake" = "before-action",
): string {
  const ids = messages.map((m) => m.id).join(" ");
  const ackInstruction = {
    "before-action": `Run \`devd ack ${ids}\` first. Ignore an id you already acted on.`,
    "after-action":
      "For each pending message, act on that ID before running `devd ack <id>` for it. If you already acted on an ID, acknowledge it without repeating the action. Use `devd inbox --peek` to check which IDs are still pending.",
    "at-wake": "devd acked these messages with this wake; act on them.",
  }[acknowledgement];
  return [
    `You have ${messages.length} new devd message${messages.length === 1 ? "" : "s"}:`,
    listing(messages, continuation, ownerPush),
    ...continuationLines(continuation, messages),
    ackInstruction,
  ].join("\n");
}
