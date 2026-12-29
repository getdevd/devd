import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { ASK_KINDS, askKindSpec } from "../core/ask-kinds.ts";
import { devdHome, inboxWaitMinutes, loadConfig, readOwnerPromptPolicy } from "../core/config.ts";
import { acquireLock, type Lock } from "../core/locks.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import { isOwnerClass } from "../core/message-routes.ts";
import { answerFromOwnerText } from "../core/owner-answer.ts";
import { type OwnerNeed, unmetOwnerNeeds } from "../core/owner-need.ts";
import { err, ok, type Result } from "../core/result.ts";
import { chiefWithoutPowers, isChiefOfStaff, isEmRole, mayActAs } from "../core/role-rank.ts";
import {
  ASK_CLASSES,
  describeMessageRefusal,
  type MessageRow,
  OWNER_RECENT_MS,
  type RefusedPush,
  type SessionRow,
  type Store,
  Urgency,
} from "../core/store.ts";
import {
  addressesOf,
  type Caller,
  callerOf,
  checkAddress,
  parentOf,
  parentRowOf,
  resolveRole,
} from "../messages/address.ts";
import { continuationLines, resumeInstruction } from "../messages/render.ts";
import { prepareStagingAnswer, prepareStagingDelivery } from "../messages/staging.ts";
import { typableText } from "../messages/typable.ts";
import { POINTER_PUSHED, runnerOf } from "../sessions/lifecycle.ts";
import { supervisedCard } from "../sessions/local-supervisor.ts";
import { sessionsLock } from "../sessions/spawn.ts";
import { deciderHolds } from "../tick/block-decider.ts";
import { isParentSender } from "../tick/card-rev.ts";
import { isCosNeed } from "../tick/cos-stuck.ts";
import { dueMail } from "../tick/due-mail.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_RETRY, EXIT_USAGE } from "./deps.ts";
import { describeHqError, hqCallOf } from "./hq-call.ts";
import { deliver, type Opened, open } from "./message-delivery.ts";
import { listing, readerOf } from "./message-listing.ts";
import { pushPointer, type TypingStep, typeIntoRow } from "./pane-typing.ts";

export { deliver } from "./message-delivery.ts";

import { recordWait, type Wait } from "../tick/wait-record.ts";
import { resetSpecSeriesOnAnswer } from "./review-spec.ts";
import { openSessionDeps, ownerWaitAge, ownerWaitText } from "./sessions.ts";
import { judgeSend, NOT_JUDGED, type SendJudgment } from "./undelivered.ts";

const TELL_USAGE = `usage: devd tell <to> <text> [--wait-for <prereq> --owner <addr> --clears-on <card> --next <action>] [--pane | --reply-to <id>] [--kind <kind>] [--urgency <high|med|low>] [--card <id>] [--incident <id> [--evidence <id>]]

  --card <id>
          name the card a BLOCKED message to owner holds up; devd sessions shows the wait
  <to>    em, tl (the TL of your project), tl:<project>, eng:<card>, owner or a session id
  --pane  type the text into the session's empty prompt now; else queued as usual.
          Refuses with "session is busy" while a turn runs; "changed failed" means the
          prompt changed before Enter
  --reply-to <id>
          point at an earlier message between you and <to>, in either direction. Cannot
          be used with --pane
  --kind <kind>
          the kind of a push to owner; spec-pass, card-filed, hand-fix and tick-error
          are never pushed
  --urgency <high|med|low>
          how soon the message matters; the tick decides from it when to wake <to>.
          Default high
  --wait-for <prereq> --owner <addr> --clears-on <card> --next <action>
          record a wait instead of a message: nothing is sent to <to>, and a repeat of the same
          <to> and <prereq> records nothing. When <card> is Done the tick tells <owner> <action> once

Stores a message for <to>. Prints queued <id>, or refused <reason> (exit 1) for an address
that names no role or session. A role without a live session gets the message later.
`;

const ASK_USAGE = `usage: devd ask <to> <question> [--reply-to <id>] [--card <id>] [--class <class>] [--default <action> [--timeout <hours>]] [--kind <ask_kind>] [--key <text>] [--incident <id> [--evidence <id>]]

  --reply-to <id>  point at an earlier message between you and <to>, in either direction
  --card <id>      name the card the ask is about; an open ask holds that card against an auto resume
  --class <class>  required for an ask to owner: ${ASK_CLASSES.join(", ")}
  --default <action>  required for an ask to owner: the action taken if no answer comes
  --timeout <hours>   hours to wait for the owner before the default is taken (default 4)
  --kind <ask_kind>   the kind of an ask to owner: ${Object.keys(ASK_KINDS).join(", ")}; with --class owner-decision it defaults to owner-decision
  --key <text>        a second ask from you with this key stores nothing and prints the first id

Stores a question for <to> and prints its id. End your turn: the answer comes as a message.
`;

const ANSWER_USAGE = `usage: devd answer <msg-id> <text> [--owner-prompt <prompt-id>] [--as-owner] [--kind local-work]

  --as-owner  store the reply as from the owner (the EM only)

  --owner-prompt <prompt-id>  link the answer to the owner prompt it relays (a prompt of your
                              own session; refused when owner prompt capture is off)

Replies to a question. A question may get more than one reply. An answer to something that is
not an ask is refused (exit 1) and changes nothing.
`;

const INBOX_USAGE = `usage: devd inbox [--json [--from-parent]] [--peek]
       devd inbox --records [--since <minutes>] [--json]
       devd inbox --wait

Lists your messages that are not acked, oldest first, and acks each one it lists. Outside a
session, these are the owner's.

  --peek  list the messages and leave them unacked; the EM also sees the held owner messages

  --records  list the records stored for you, newest first, and ack nothing. A record is a
          message of a kind that needs no action: it is never pending and wakes no one.
          --since <minutes> lists only the records of the last minutes.

  --wait  on HQ, check the store every second and return when you have a message to see
          now: prints "<n> messages", or "no messages" after inbox.wait_minutes (0: no
          limit). One wait runs per session; another call prints "waiting: a wait is already active; end the turn". Acks nothing.
`;

const ACK_USAGE = `usage: devd ack <id>... [--reason <text>]

Marks messages as taken. Only messages addressed to you can be acked; one that is not
refuses the whole call. Acking twice changes nothing.
--reason  also closes each id, which must be a message to the owner, with that reason. A closed
          request is not listed again in the owner reminder.
`;

const MESSAGES_USAGE = `usage: devd messages <session> [--json]
       devd messages --open-owner [--json]
       devd messages --refused [<session>] [--json]

  <session>   a session id, or a role address such as eng:<card>
  --open-owner  list the open messages to the owner, oldest first, with card, age and the sessions each holds up
  --refused   list the pushes to the owner that the push rules refused, oldest first

Lists the messages sent by or to the session and the role address it owns, oldest first.
`;

/** A message id: a positive whole number. */
const MsgId = z
  .string()
  .regex(/^[1-9][0-9]*$/, "a message id is a whole number")
  .transform(Number);

/** Runs `body` with the store and the caller, and closes the store after it. */
function withCaller(
  deps: CliDeps,
  command: string,
  body: (opened: Opened, caller: Caller) => number,
): number {
  const opened = open(deps, command);
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    if (!caller.ok) {
      deps.err(`devd ${command}: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    return body(opened, caller.value);
  } finally {
    opened.store.close();
  }
}

/** Turns storage exceptions into a failed command without claiming the message was queued. */
function withCallerForSend(
  deps: CliDeps,
  command: string,
  body: (opened: Opened, caller: Caller) => number,
): number {
  if (deps.noRecover) return withCaller(deps, command, body);
  try {
    return withCaller(deps, command, body);
  } catch (error) {
    deps.err(
      `devd ${command}: queue failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return EXIT_FAIL;
  }
}

const Pair = z.tuple([z.string().min(1), z.string().trim().min(1)]);
/** The one-argument form: the text alone, sent to the caller's parent. */
const Single = z.tuple([z.string().trim().min(1)]);
const Positionals = z.union([Pair, Single]);

const PANE_TEXT_ERROR = "devd tell: --pane text must have no control characters\n";
/** The longest `--pane` text: 400 or more characters are refused, so the text fits the captured lines. */
const PANE_TEXT_MAX = 399;
const PANE_LENGTH_ERROR = `devd tell: --pane text must be at most ${PANE_TEXT_MAX} characters\n`;
/** A message id for `--reply-to`: decimal digits only, 1 to the largest safe integer. */
const ReplyTo = z
  .string()
  .regex(/^[1-9][0-9]*$/, "--reply-to takes a message id: a positive whole number")
  .transform(Number)
  .refine(Number.isSafeInteger, "--reply-to takes a message id: a positive whole number");
const PushFlags = {
  incident: ReplyTo.optional(),
  evidence: ReplyTo.optional(),
  class: z.string().optional(),
  kind: z.string().optional(),
  "owner-must-clear": z.boolean().optional(),
};
const WaitArgs = {
  "wait-for": z.string().min(1).optional(),
  owner: z.string().min(1).optional(),
  "clears-on": z.string().min(1).optional(),
  next: z.string().min(1).optional(),
};
const PaneFlag = z.strictObject({
  ...WaitArgs,
  pane: z.boolean().optional(),
  card: z.string().min(1).optional(),
  "reply-to": ReplyTo.optional(),
  urgency: Urgency.optional(),
  ...PushFlags,
});
const AskFlags = z.strictObject({
  "reply-to": ReplyTo.optional(),
  card: z.string().min(1).optional(),
  default: z.string().optional(),
  timeout: z.string().optional(),
  key: z.string().min(1).optional(),
  test: z.boolean().optional(),
  ...PushFlags,
});

/** Why `--pane` cannot type the text as given, or null. */
const paneTextError = (text: string): string | null => {
  if (!typableText(text)) return PANE_TEXT_ERROR;
  return text.length > PANE_TEXT_MAX ? PANE_LENGTH_ERROR : null;
};

/**
 * The live row `--pane` types into, or null. `owner` and `em` match no row. A row whose
 * session id is `to` wins, live or gone; a gone one is refused, with no fall-through to a name.
 */
function paneTarget(store: Store, to: string): SessionRow | null {
  if (to === "owner" || to === "em") return null;
  // With the operator split the em pane gets no typing from here, whatever name or id is given.
  const rows = store.listSessions().filter((r) => !(store.operatorOn && r.role === "em"));
  const byId = rows.find((r) => r.session_id === to);
  if (byId !== undefined) return byId.status === "gone" ? null : byId;
  return rows.find((r) => r.name === to && r.status !== "gone") ?? null;
}

/**
 * Types the stored message `id` into the target's empty prompt. Returns why it did not,
 * or null once the pointer left the prompt; the message stays unread. The existing sessions
 * lock serializes explicit typing with automatic tick delivery. A step that fails after typing starts
 * is not retried and sends no cleanup keys: the sender reads the pane.
 */
async function typeInto(
  deps: CliDeps,
  command: string,
  to: string,
  id: number,
): Promise<
  { readonly refused: string } | { readonly failed: { step: TypingStep; detail: string } } | null
> {
  const opened = openSessionDeps(deps, command);
  if (!opened.ok) return { refused: opened.error };
  const lock = await sessionsLock(opened.value);
  if (!lock.ok) {
    opened.value.store.close();
    return { refused: lock.error };
  }
  try {
    // Tick may have notified this durable message before this sender acquired the lock.
    if (opened.value.store.eventsOfKind(POINTER_PUSHED).some((e) => e.data.message === id))
      return null;
    const row = paneTarget(opened.value.store, to);
    if (row === null) return { refused: "no live session" };
    // The prompt gets a pointer, not the text: the text stays in the store for the hook.
    const sender = opened.value.store.getMessage(id)?.from_addr ?? "";
    return await typeIntoRow(
      deps,
      opened.value.store,
      runnerOf(row, opened.value),
      row,
      [to],
      [id],
      pushPointer(id, sender, opened.value.store),
    );
  } finally {
    lock.value.release();
    opened.value.store.close();
  }
}

type SendArgs = {
  /** Undefined in the one-argument form: the send goes to the caller's parent. */
  readonly to: string | undefined;
  readonly text: string;
  /** Whether `--pane` was given; only `tell` takes it. */
  readonly pane: boolean;
  /** The text as typed, before `Pair` trims it. */
  readonly rawText: string;
  /** The message `--reply-to` points at. */
  readonly replyTo: number | undefined;
  /** `--card`: the card the ask names. */
  readonly cardId: string | undefined;
  /** `--class`, `--owner-must-clear` and `--kind`: how a push to the owner is classed. */
  readonly incident: number | undefined;
  readonly evidence: number | undefined;
  readonly pushClass: string | undefined;
  /** `--urgency` of `tell`; undefined sends `high`. */
  readonly urgency: Urgency | undefined;
  readonly pushKind: string | undefined;
  /** `--wait-for`, `--owner`, `--clears-on` and `--next` of `tell`: a wait record, not a message. */
  readonly wait: Record<"wait-for" | "owner" | "clears-on" | "next", string | undefined>;
  readonly ownerMustClear: boolean | undefined;
  /** `--default` and `--timeout` of an ask to the owner, as typed. */
  readonly defaultText: string | undefined;
  readonly timeoutRaw: string | undefined;
  /** `--key` of an ask: its idempotency key. */
  readonly key: string | undefined;
  /** `--test` of an ask: a typed owner-decision ask for the sandbox sink, never the owner. */
  readonly test: boolean | undefined;
};

const PUSH_OPTIONS: ParseArgsOptionsConfig = {
  incident: { type: "string" },
  evidence: { type: "string" },
  class: { type: "string" },
  kind: { type: "string" },
  "owner-must-clear": { type: "boolean" },
};

/** The flags only one verb takes: `ask` has the card and the owner default, `tell` the urgency. */
function verbFlags(flags: {
  card?: string | undefined;
  urgency?: Urgency | undefined;
  default?: string | undefined;
  timeout?: string | undefined;
  key?: string | undefined;
  test?: boolean | undefined;
}): Pick<SendArgs, "cardId" | "urgency" | "defaultText" | "timeoutRaw" | "key" | "test"> {
  return {
    cardId: flags.card,
    urgency: flags.urgency,
    defaultText: flags.default,
    timeoutRaw: flags.timeout,
    key: flags.key,
    test: flags.test,
  };
}

function parseSend(verb: "tell" | "ask", args: readonly string[]): Result<SendArgs, string> {
  // `Pair` trims the text; `--pane` checks the text as typed, so keep the raw argument.
  let rawText = "";
  const positionals = z.preprocess((v) => {
    const raw = z.array(z.string()).safeParse(v);
    if (raw.success) rawText = raw.data.length === 2 ? (raw.data[1] ?? "") : (raw.data[0] ?? "");
    return v;
  }, Positionals);
  const parsed =
    verb === "tell"
      ? parseCommand(
          args,
          {
            pane: { type: "boolean" },
            "wait-for": { type: "string" },
            owner: { type: "string" },
            "clears-on": { type: "string" },
            next: { type: "string" },
            card: { type: "string" },
            "reply-to": { type: "string" },
            urgency: { type: "string" },
            ...PUSH_OPTIONS,
          },
          PaneFlag,
          positionals,
        )
      : parseCommand(
          args,
          {
            "reply-to": { type: "string" },
            card: { type: "string" },
            default: { type: "string" },
            timeout: { type: "string" },
            key: { type: "string" },
            test: { type: "boolean" },
            ...PUSH_OPTIONS,
          },
          AskFlags,
          positionals,
        );
  if (!parsed.ok) return parsed;
  const pos = parsed.value.positionals;
  const to = pos.length === 2 ? pos[0] : undefined;
  const text = pos.length === 2 ? pos[1] : pos[0];
  const pane = "pane" in parsed.value.flags && parsed.value.flags.pane === true;
  const replyTo = parsed.value.flags["reply-to"];
  const { class: pushClass, kind: pushKind } = parsed.value.flags;
  if (pane && replyTo !== undefined) return err("--reply-to cannot be used with --pane");
  return ok({
    to,
    text,
    pane,
    rawText,
    replyTo,
    pushClass,
    pushKind,
    wait: waitFlags(parsed.value.flags),
    incident: parsed.value.flags.incident,
    evidence: parsed.value.flags.evidence,
    ownerMustClear: parsed.value.flags["owner-must-clear"],
    ...verbFlags(parsed.value.flags),
  });
}

function waitFlags(flags: object): SendArgs["wait"] {
  const f = z.object(WaitArgs).parse(flags);
  return {
    "wait-for": f["wait-for"],
    owner: f.owner,
    "clears-on": f["clears-on"],
    next: f.next,
  };
}

/** The wait the flags name, with `to` and the project left for the caller to resolve; an error when partial. */
function waitOfArgs(a: SendArgs): (Wait & { to: string }) | string | undefined {
  const w = a.wait;
  const given = Object.values(w).filter((v) => v !== undefined).length;
  if (given === 0) return undefined;
  if (given < 4 || a.to === undefined || a.pane || a.replyTo !== undefined)
    return "--wait-for needs --owner, --clears-on and --next, a <to>, and no --pane or --reply-to";
  return {
    to: a.to,
    project: "",
    prerequisite: w["wait-for"] ?? "",
    owner: w.owner ?? "",
    clearsOn: w["clears-on"] ?? "",
    next: w.next ?? "",
  };
}

function ownerPushRoute(to: string, localQuestion: boolean | undefined): boolean {
  return to === "owner" && localQuestion !== true;
}

/**
 * The kind of a send between sessions, from its verb: an ask is a `session-ask`, a reply a
 * `session-answer`, a line the owner types an `owner-line`, and any other tell a `session-tell`.
 */
function sessionKindOf(
  m: { type: "message" | "ask"; from: string; replyTo: number | undefined },
  given: MessageKind | undefined,
): MessageKind {
  if (given !== undefined) return given;
  if (m.type === "ask") return "session-ask";
  if (m.replyTo !== undefined) return "session-answer";
  return m.from === "owner" ? "owner-line" : "session-tell";
}

/** Stores the message; the exit code to return, after an error line, when it is refused. */
function storeSend(
  store: Store,
  deps: CliDeps,
  verb: string,
  m: {
    type: "message" | "ask";
    from: string;
    to: string;
    text: string;
    replyTo: number | undefined;
    cardId?: string | undefined;
    urgency?: Urgency | undefined;
    messageKind?: MessageKind | undefined;
    messageClass?: string | undefined;
    maxPerHour: number;
    localQuestion?: boolean;
    push: {
      owner_default: { text: string; timeout_ms: number } | undefined;
      ask_kind?: string | undefined;
      idempotency_key?: string | undefined;
      class: string | undefined;
      push_kind: string | undefined;
      owner_must_clear: boolean | undefined;
    };
  },
): { id: number } | { exit: number } {
  const {
    replyTo,
    push,
    maxPerHour,
    cardId,
    urgency,
    localQuestion,
    messageKind,
    messageClass,
    ...rest
  } = m;
  const card = { card_id: cardId };
  const kind = sessionKindOf(m, messageKind);
  if (ownerPushRoute(m.to, localQuestion)) {
    // An owner text is stored as owner -> em, so a reply to it is matched by the EM's name.
    const sender = replyTo === undefined ? undefined : store.getSession(m.from);
    const pushed = pushToOwner(store, deps, verb, {
      type: m.type,
      from: sender?.role === "em" ? sender.name : m.from,
      text: m.text,
      max_per_hour: maxPerHour,
      require_default: true,
      ...push,
      ...card,
      kind,
      ...(replyTo === undefined ? {} : { reply_to: replyTo }),
    });
    return typeof pushed === "number" ? { exit: pushed } : pushed;
  }
  try {
    return {
      id: store.addMessage({
        kind,
        message_class: messageClass,
        ask_kind: push.ask_kind,
        ...rest,
        ...card,
        idempotency_key: push.idempotency_key,
        urgency,
        ...(replyTo === undefined ? {} : { reply_to: replyTo }),
      }),
    };
  } catch (e) {
    if (replyTo === undefined) throw e;
    deps.err(`devd ${verb}: refused: ${e instanceof Error ? e.message : String(e)}\n`);
    return { exit: EXIT_FAIL };
  }
}

/** What a sender does about each refusal of a push to the owner. */
const PUSH_FIX: Readonly<Record<string, string>> = {
  role: "only the EM may push to the owner; ask the EM with `devd ask em`",
  kind: "this --kind is never pushed; send the text without --kind",
  untagged:
    "give --class BLOCKED, RELEASE or SUMMARY (URGENT: EM only), or start line 1 with BLOCKED, RELEASE or SUMMARY",
  "too-long": "shorten the text to at most 400 characters",
  "bare-id": "name each id with a few words of what it is",
  "message-number": "describe the message instead of naming its number",
  "pane-frame": "remove the pane text and state the one fact or question in plain words",
  escalation: "send the original ask once, not the escalation chain",
  "spec-cap-notice": "spec review cap raises go to the EM, not the owner",
  "not-owner-clear": "add --owner-must-clear to a BLOCKED push",
  "ask-class": `give --class <class>, one of ${ASK_CLASSES.join(", ")}`,
  "no-default": "give --default with the action to take if the owner does not answer",
};

/** Prints a refusal on stdout (the old line) and on stderr with its fix; the exit code to return. */
function refuse(deps: CliDeps, verb: string, reason: string, fix: string | undefined): number {
  deps.out(`refused ${reason}\n`);
  deps.err(`devd ${verb}: refused ${reason}${fix === undefined ? "" : `: ${fix}`}\n`);
  return EXIT_FAIL;
}

/** Prints the owner push rate refusal with the time the next tell may go; the exit code. */
function refuseRate(deps: CliDeps, verb: string, nextAt: number): number {
  const when = new Date(nextAt).toISOString();
  deps.out(`refused owner push rate reached; next tell may go at ${when}\n`);
  deps.err(
    `devd ${verb}: refused owner push rate reached: the next tell may go at ${when}; nothing was stored, so resend the content then\n`,
  );
  return EXIT_FAIL;
}

const DESTINATION_FIX =
  "send to em, tl, tl:<project>, eng:<card>, owner, lead (EM only) or a known session id";

/**
 * Stores a push to the owner if the push rules allow it. Otherwise returns the exit code,
 * after printing the stored refusal reason or, when nothing could be written, a retry line.
 */
function pushToOwner(
  store: Store,
  deps: CliDeps,
  verb: string,
  m: Parameters<Store["pushToOwner"]>[0],
): { id: number } | number {
  try {
    const res = store.pushToOwner(m);
    if (res.ok) return { id: res.id };
    if (res.reason === "rate") return refuseRate(deps, verb, res.next_at);
    return refuse(deps, verb, res.reason, PUSH_FIX[res.reason]);
  } catch (e) {
    deps.err(
      `devd ${verb}: retry: nothing was stored: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return EXIT_RETRY;
  }
}

/** The command an EM runs itself, by the routine class it must not ask the lead or owner for. */
const EM_OWN_COMMAND: Readonly<Record<string, string>> = {
  "verify-reset": "devd verify --reset <card>",
  "review-cap-raise": "devd review raise-cap <card>",
};

/** The refusal for an EM send of a routine class to the lead or the owner; null when it is allowed. */
function emRoutineRefusal(
  store: Store,
  caller: Caller,
  to: string,
  pushClass: string | undefined,
): string | null {
  if (to !== "lead" && to !== "owner") return null;
  if (pushClass === undefined || !Object.hasOwn(EM_OWN_COMMAND, pushClass)) return null;
  if (!isEmRole(store.getSession(caller.from)?.role)) return null;
  return `the EM runs ${pushClass} itself: run \`${EM_OWN_COMMAND[pushClass]}\``;
}

/** The owner tag a lead route sets: the first line the owner push rule accepts. */
const LEAD_TAG: Readonly<Record<string, string>> = { ask: "BLOCKED", tell: "SUMMARY" };

/**
 * Stores a lead send straight to the owner address with the tag for its verb, and records who
 * routed it. Only the EM may use it. The push rule is not on this path.
 */
function leadSend(
  store: Store,
  deps: CliDeps,
  verb: "tell" | "ask",
  caller: Caller,
  text: string,
  replyTo: number | undefined,
  maxPerHour: number,
  cardId: string | undefined,
): { id: number } | { exit: number } {
  const row = store.getSession(caller.from);
  if (row?.role !== "em")
    return {
      exit: refuse(
        deps,
        verb,
        "role",
        "only the EM may send to the lead; ask the EM with `devd ask em`",
      ),
    };
  try {
    // The rate check and the insert are one write transaction, so two calls cannot both pass.
    const sent = store.atomicallyNow(() => {
      const wait = store.pushRateWait({
        type: verb === "tell" ? "message" : "ask",
        from: caller.from,
        text,
        max_per_hour: maxPerHour,
      });
      if (wait !== null) return { wait };
      const id = store.addMessage({
        kind:
          verb === "ask"
            ? "session-ask"
            : replyTo === undefined
              ? "session-tell"
              : "session-answer",
        type: verb === "tell" ? "message" : "ask",
        from: caller.from,
        to: "owner",
        text: `${LEAD_TAG[verb]}\n${text}`,
        card_id: cardId,
        ...(replyTo === undefined ? {} : { reply_to: replyTo }),
      });
      // The SUMMARY tag hides the BLOCKED start of the text: mark the exemption explicitly.
      if (text.startsWith("BLOCKED:")) store.appendEvent("owner.rate-exempt", { message: id });
      return { id };
    });
    if ("wait" in sent) return { exit: refuseRate(deps, verb, sent.wait) };
    const id = sent.id;
    store.appendEvent("ask.routed", { message: id, routed_from: row.name });
    return { id };
  } catch (e) {
    deps.err(`devd ${verb}: refused: ${e instanceof Error ? e.message : String(e)}\n`);
    return { exit: EXIT_FAIL };
  }
}

/** The address a send goes to, or the reason it is refused. */
function routeOf(
  store: Store,
  projects: readonly string[],
  caller: Caller,
  to: string,
  pushClass: string | undefined,
): Result<string, string> {
  const routine = emRoutineRefusal(store, caller, to, pushClass);
  if (routine !== null) return err(routine);
  const resolved = resolveRole(to, caller, store);
  return resolved.ok ? checkAddress(resolved.value, store, projects) : resolved;
}

/** The refusal of an operator send to the owner: only the session at em speaks to the owner. */
const OPERATOR_OWNER_REFUSAL =
  "the operator does not speak to the owner; the session at em does. Send it to em with `devd tell em` or `devd ask em`";

/** The refusal of an operator send to em with no owner class: em is the owner's window. */
const OPERATOR_EM_REFUSAL =
  "em is the owner's window; send --kind owner-decision or --kind owner-finding, or put status on the card";

/** What `tell` and `ask` print once the message is stored. */
const queuedLine = (verb: string, id: number, role?: string): string => {
  if (verb === "tell") return `queued ${id}\n`;
  if (role === "tl" || isEmRole(role) || role === "engineer")
    return `queued ${id}; only dependent work waits; continue independent work; do not wait or poll for the answer\n`;
  return `queued ${id}; end your turn\n`;
};

/** Where a TL or Engineer send goes: re-routed to the parent, or refused with the reason. */
type SenderRoute = { to: string; routedFrom?: string } | { refused: string };

/**
 * Applies the sender-role rules: a send never skips the parent and never goes sideways. The EM,
 * a groomer and a sender outside a session send as addressed.
 */
function tlRoute(project: string, addr: string): SenderRoute {
  if (addr === "owner") return { to: "em", routedFrom: addr };
  if (addr.startsWith("tl:") && addr !== `tl:${project}`)
    return { refused: "a TL does not send to another TL; send to em, your parent" };
  return { to: addr };
}

function engineerRoute(project: string, name: string, addr: string): SenderRoute {
  const parent = `tl:${project}`;
  // A TL of another project is not the parent, and it may have no session: the parent gets it.
  if (addr === "em" || addr === "owner" || (addr.startsWith("tl:") && addr !== parent))
    return { to: parent, routedFrom: addr };
  if (addr.startsWith("eng:") && addr !== name)
    return {
      refused: `an Engineer does not send to another Engineer; send to ${parent}, your parent`,
    };
  return { to: addr };
}

/** The refusal of a plain tell from a lead to its parent. */
const LEAD_STATUS_REFUSAL =
  'status: a lead reaches its parent only by devd ask (a question) or devd tell --reply-to <id> (an answer); put status on the card with devd card comment <card> "<text>"';

/** True when `addr` is the EM or the operator: by role address, session id or session name. */
function isLeadParent(store: Store, addr: string): boolean {
  if (addr === "em" || addr === "ops" || addr === "owner") return true;
  const target = store.getSession(addr);
  return target !== null && (isEmRole(target.role) || target.role === "operator");
}

function senderRoute(store: Store, caller: Caller, addr: string, plainTell = false): SenderRoute {
  const row = caller.from === "owner" ? null : store.getSession(caller.from);
  if (row?.role !== "tl" && row?.role !== "engineer") return { to: addr };
  if (row.project === null)
    return { refused: "this session has no parent: its row has no project" };
  if (row.role === "tl" && plainTell && isLeadParent(store, addr))
    return { refused: LEAD_STATUS_REFUSAL };
  return row.role === "tl"
    ? tlRoute(row.project, addr)
    : engineerRoute(row.project, row.name, addr);
}

const DEFAULT_OWNER_WAIT_HOURS = 4;
const HOUR_MS = 3_600_000;

/** True when `--timeout` is a positive number of hours. */
const validTimeout = (raw: string): boolean => /^(\d+\.?\d*|\.\d+)$/.test(raw) && Number(raw) > 0;

/** The error text for a bad `--timeout`, or null. */
const timeoutError = (verb: string, raw: string | undefined, usage: string): string | null =>
  raw === undefined || validTimeout(raw)
    ? null
    : `devd ${verb}: --timeout must be a positive number of hours\n${usage}`;

/** The text and exit code of a send whose arguments are refused before the store is read, or null. */
function argError(verb: string, a: SendArgs, usage: string): { text: string; code: number } | null {
  const timeout = timeoutError(verb, a.timeoutRaw, usage);
  if (timeout !== null) return { text: timeout, code: EXIT_FAIL };
  const badText = a.pane ? paneTextError(a.rawText) : null;
  return badText === null ? null : { text: `${badText}${usage}`, code: EXIT_USAGE };
}

/**
 * The kind of an ask: its `--kind` to any recipient; to the owner, `owner-decision` for that class
 * when no `--kind` is given.
 */
function askKindOf(a: SendArgs, toOwnerAsk: boolean, isAsk: boolean): string | undefined {
  if (!isAsk) return undefined;
  if (a.pushKind !== undefined) return a.pushKind;
  return toOwnerAsk && a.pushClass === "owner-decision" ? "owner-decision" : undefined;
}

/** The refusal of a registry kind sent to a recipient that is not its owner, or null. */
function askKindOwnerRefusal(kind: string | undefined, to: string): string | null {
  const spec = kind === undefined ? null : askKindSpec(kind);
  if (spec === null || spec.owner === to) return null;
  return `--kind ${kind} goes to ${spec.owner}, not ${to}`;
}

/** The refusal of an unknown ask kind or of a kind sent to a recipient that is not its owner. */
function askKindRefusal(
  kind: string | undefined,
  to: string,
): { error: string; fix: string | undefined } | null {
  if (kind !== undefined && askKindSpec(kind) === null)
    return { error: `kind ${kind}`, fix: `--kind is one of ${Object.keys(ASK_KINDS).join(", ")}` };
  const wrongOwner = askKindOwnerRefusal(kind, to);
  return wrongOwner === null ? null : { error: wrongOwner, fix: undefined };
}

/** To em the `--kind` of an ask is a class; a registry kind that em does not own is refused. */
function emKindRefusal(
  toEm: boolean,
  verb: string,
  kind: string | undefined,
  to: string,
): string | null {
  if (!toEm || verb !== "ask" || kind === undefined) return null;
  return askKindSpec(kind)?.owner === "owner" ? null : askKindOwnerRefusal(kind, to);
}

/** The default action and wait of an ask to the owner, or undefined without `--default`. */
function ownerDefaultOf(a: SendArgs): { text: string; timeout_ms: number } | undefined {
  const text = a.defaultText?.trim() ?? "";
  if (text === "") return undefined;
  const hours = a.timeoutRaw === undefined ? DEFAULT_OWNER_WAIT_HOURS : Number(a.timeoutRaw);
  return { text, timeout_ms: Math.round(hours * HOUR_MS) };
}

/** Stores the message for a parsed send: by the lead route or the checked address. */
function storeFor(
  store: Store,
  projects: readonly string[],
  maxPerHour: number,
  caller: Caller,
  deps: CliDeps,
  verb: "tell" | "ask",
  parsedArgs: SendArgs,
): { id: number; addr: string } | { exit: number } {
  let to = parsedArgs.to;
  if (to === undefined) {
    const parent = parentOf(parentRowOf(caller, store), store.operatorOn);
    if (parent === null) {
      const reason = "no parent for a call outside a session";
      return {
        exit: refuse(deps, verb, reason, `use the two-argument form: devd ${verb} <to> "<text>"`),
      };
    }
    to = parent;
  }
  const addressed = { ...parsedArgs, to };
  return store.atomicallyNow(() =>
    addressed.test === true
      ? storeSandboxAsk(store, deps, verb, caller, addressed)
      : storeAddressed(store, projects, maxPerHour, caller, deps, verb, addressed),
  );
}

/**
 * What a send to em needs. Only the operator may name an owner class, the one filter into em; with
 * the operator on, its send with no owner class is refused, unless it is the first reply to an ask
 * that em sent. From any other session the class is ignored.
 */
function emSendCheck(
  store: Store,
  sender: SessionRow | null,
  to: string,
  a: SendArgs,
  verb: string,
): { toEm: boolean; refusal: string | null; messageClass: string | undefined } {
  const toEm = to === "em" || store.getSession(to)?.role === "em";
  const operator = toEm && sender?.role === "operator";
  const messageClass = operator && isOwnerClass(a.pushKind) ? a.pushKind : undefined;
  const refused =
    operator &&
    store.operatorOn &&
    messageClass === undefined &&
    !store.firstReplyToEmAsk(a.replyTo ?? null);
  const refusal = refused ? OPERATOR_EM_REFUSAL : emKindRefusal(toEm, verb, a.pushKind, to);
  return { toEm, refusal, messageClass };
}

/** True when the operator sends to the owner or to the lead address. */
function operatorToOwner(sender: SessionRow | null, to: string): boolean {
  return sender?.role === "operator" && (to === "owner" || to === "lead");
}

/** The refusal of an EM tell to the owner that is not a need, a finding or the digest. */
const EM_OWNER_REFUSAL = "the owner gets only a need (devd ask owner), a finding or the digest";

/** The push kinds an EM tell to the owner may carry. */
const EM_OWNER_KINDS: readonly (string | undefined)[] = [
  "owner-decision",
  "owner-finding",
  "digest",
];

/** True when an EM tell to the owner or the lead is neither a finding, the digest nor NO_REPLY. */
function emOwnerEcho(
  sender: SessionRow | null,
  verb: string,
  a: SendArgs & { to: string },
): boolean {
  return (
    verb === "tell" &&
    isEmRole(sender?.role) &&
    (a.to === "owner" || a.to === "lead") &&
    !EM_OWNER_KINDS.includes(a.pushKind) &&
    a.rawText.trim() !== "NO_REPLY"
  );
}

/** The refusal of a send to the owner or the lead address by the operator or the EM, or null. */
function ownerSendRefusal(
  sender: SessionRow | null,
  verb: string,
  a: SendArgs & { to: string },
): string | null {
  if (operatorToOwner(sender, a.to)) return OPERATOR_OWNER_REFUSAL;
  return emOwnerEcho(sender, verb, a) ? EM_OWNER_REFUSAL : null;
}

const CARD_IN_TEXT = /(?<![A-Za-z0-9-])[A-Z][A-Z0-9]*-\d+(?![A-Za-z0-9-])/g;

/**
 * The refusal of a TL's send that would reach the owner, or that would take a card with an open
 * blocker to ops or the EM: the blocker has its own three ways out. Null for any other send.
 */
function tlBlockerRefusal(
  store: Store,
  sender: SessionRow | null,
  to: string,
  a: SendArgs,
): string | null {
  if (sender?.role !== "tl") return null;
  if (to === "owner") return "escalate to the EM";
  const toEm = to === "em" || isLeadParent(store, to);
  if (!toEm) return null;
  const named = new Set([...(a.text.match(CARD_IN_TEXT) ?? []), ...(a.cardId ? [a.cardId] : [])]);
  const held = store
    .listBlockers()
    .filter((b) => named.has(b.card) && b.project === sender.project);
  if (held.length === 0) return null;
  const lines = held.map(
    (b) =>
      `blocker ${b.id} on ${b.card} (${b.cause}, ${b.state}): ${
        b.state === "open" && !b.owner.startsWith("tl:")
          ? "the EM owns it"
          : `end your part with devd blocker escalate ${b.id} --reason <text>, or devd blocker missing ${b.id} --capability <text>`
      }`,
  );
  return `this card has an open blocker. ${lines.join("; ")}`;
}

/** The destination of a send, or the exit of a refusal: no route, or a blocker of the TL. */
function routeChecked(
  store: Store,
  projects: readonly string[],
  caller: Caller,
  sender: SessionRow | null,
  deps: CliDeps,
  verb: "tell" | "ask",
  a: SendArgs & { to: string },
): { to: string } | { exit: number } {
  const checked = routeOf(store, projects, caller, a.to, a.pushClass);
  if (!checked.ok) return { exit: refuse(deps, verb, checked.error, DESTINATION_FIX) };
  const blocked = tlBlockerRefusal(store, sender, checked.value, a);
  if (blocked !== null) return { exit: refuse(deps, verb, blocked, undefined) };
  return { to: checked.value };
}

/** True for a tell of a digest to the owner from the chief of staff: devd sends the digest. */
function chiefOfStaffDigest(
  store: Store,
  sender: SessionRow | null,
  verb: string,
  a: SendArgs & { to: string },
): boolean {
  return (
    verb === "tell" &&
    a.to === "owner" &&
    a.pushKind === "digest" &&
    isChiefOfStaff(sender?.role, store.operatorOn)
  );
}

/** The exit of a send to the owner that stops before storage: a refusal, or the digest of the chief of staff. */
function ownerSendExit(
  store: Store,
  deps: CliDeps,
  sender: SessionRow | null,
  verb: "tell" | "ask",
  a: SendArgs & { to: string },
): number | null {
  const toOwner = ownerSendRefusal(sender, verb, a);
  if (toOwner !== null) return refuse(deps, verb, toOwner, undefined);
  if (!chiefOfStaffDigest(store, sender, verb, a)) return null;
  deps.out("devd sends the digest itself; nothing was stored\n");
  return 0;
}

function storeAddressed(
  store: Store,
  projects: readonly string[],
  maxPerHour: number,
  caller: Caller,
  deps: CliDeps,
  verb: "tell" | "ask",
  a: SendArgs & { to: string },
): { id: number; addr: string } | { exit: number } {
  const { kind: callerKind } = caller;
  const sender = callerKind === "session" ? store.getSession(caller.from) : null;
  const early = ownerSendExit(store, deps, sender, verb, a);
  if (early !== null) return { exit: early };
  if (a.to === "lead") return storeLeadReport(store, deps, verb, caller, a, maxPerHour, sender);
  const checked = routeChecked(store, projects, caller, sender, deps, verb, a);
  if ("exit" in checked) return checked;
  const route = senderRoute(store, caller, checked.to, verb === "tell" && a.replyTo === undefined);
  if ("refused" in route) return { exit: refuse(deps, verb, route.refused, undefined) };
  const em = emSendCheck(store, sender, route.to, a, verb);
  if (em.refusal !== null) return { exit: refuse(deps, verb, em.refusal, undefined) };
  const localCard =
    verb === "ask" && route.to.startsWith("tl:") ? supervisedCard(store, sender) : null;
  const recipient = paneTarget(store, route.to);
  const staged = prepareStagingDelivery(
    store,
    localCard !== null && a.incident !== undefined ? { ...a, cardId: localCard } : a,
    route.to === "owner" || localCard !== null,
    sender,
    recipient?.role === "engineer" ? recipient : null,
    route.to,
    localCard !== null,
  );
  if (!staged.ok) return { exit: refuse(deps, verb, staged.error, undefined) };
  return storeRouted(
    store,
    deps,
    verb,
    caller,
    // To em the value of --kind is a class, never a push kind.
    em.toEm ? { ...a, pushKind: undefined, messageClass: em.messageClass } : a,
    maxPerHour,
    route,
    staged.value,
    recipient,
    localCard,
  );
}

/** The sandbox sink: the addressee and the class mark of a `--test` ask. */
const SANDBOX = "sandbox";

/** The refusal of a `--test` ask that is not a card-less owner-decision ask to owner, or null. */
function sandboxRefusal(caller: Caller, a: SendArgs & { to: string }): string | null {
  const { kind: callerKind } = caller;
  if (callerKind !== "session") return "--test needs a tagged session";
  if (a.to !== "owner") return "--test is an ask to owner";
  if (a.pushClass !== "owner-decision") return "--test needs --class owner-decision";
  if (a.cardId !== undefined) return "--test takes no --card";
  if (a.replyTo !== undefined) return "--test takes no --reply-to";
  return null;
}

/**
 * Stores a `--test` ask at the sandbox, marked `sandbox`. Nothing here reaches the owner: the
 * owner's lists, push and digest read only asks addressed to `owner`. The ask worker claims it
 * by its kind like any owner-decision ask.
 */
function storeSandboxAsk(
  store: Store,
  deps: CliDeps,
  verb: "tell" | "ask",
  caller: Caller,
  a: SendArgs & { to: string },
): { id: number; addr: string } | { exit: number } {
  const reason = verb === "ask" ? sandboxRefusal(caller, a) : "--test is for devd ask";
  if (reason !== null) return { exit: refuse(deps, verb, reason, undefined) };
  const sent = storeSend(store, deps, verb, {
    type: "ask",
    from: caller.from,
    to: SANDBOX,
    text: a.rawText,
    replyTo: undefined,
    messageClass: SANDBOX,
    maxPerHour: 0,
    push: {
      owner_default: undefined,
      ask_kind: "owner-decision",
      idempotency_key: a.key,
      class: a.pushClass,
      push_kind: undefined,
      owner_must_clear: undefined,
    },
  });
  if ("exit" in sent) return sent;
  const { id } = sent;
  return { id, addr: SANDBOX };
}

function storeLeadReport(
  store: Store,
  deps: CliDeps,
  verb: "tell" | "ask",
  caller: Caller,
  a: SendArgs,
  maxPerHour: number,
  sender: SessionRow | null,
): { id: number; addr: string } | { exit: number } {
  const routine = emRoutineRefusal(store, caller, "lead", a.pushClass);
  if (routine !== null) return { exit: refuse(deps, verb, routine, undefined) };
  const checked = prepareStagingDelivery(store, a, true, sender, null, "lead");
  if (!checked.ok) return { exit: refuse(deps, verb, checked.error, undefined) };
  const staging = checked.value;
  const sent = leadSend(
    store,
    deps,
    verb,
    caller,
    staging?.text ?? a.rawText,
    a.replyTo,
    maxPerHour,
    staging?.card ?? a.cardId,
  );
  if ("exit" in sent) return sent;
  if (staging !== null)
    store.appendEvent(staging.event.kind, { ...staging.event.data, message: sent.id });
  return { id: sent.id, addr: "owner" };
}

/**
 * Words the owner typed outside a session answer the owner's needs and requests. A tell that devd
 * sends itself (the tick, a gate) has no session either, but it is not the owner's word.
 */
function answerNeedsAsOwner(store: Store, caller: Caller, deps: CliDeps, text: string): void {
  const { kind: callerKind } = caller;
  if (callerKind === "owner" && deps.noRecover !== true && deps.sendAs === undefined)
    answerFromOwnerText(store, text, { requireReplyWord: true });
}

/** The stored text: the sender's own, or the text a staging delivery made for it. */
function routedText(
  staging: Extract<ReturnType<typeof prepareStagingDelivery>, { ok: true }>["value"],
  toOwner: boolean,
  a: { rawText: string; text: string },
): string {
  if (staging === null) return toOwner ? a.rawText : a.text;
  return toOwner && staging.kept !== true ? `SUMMARY:\n${staging.text}` : staging.text;
}

function storeRouted(
  store: Store,
  deps: CliDeps,
  verb: "tell" | "ask",
  caller: Caller,
  a: SendArgs & { messageClass?: string | undefined },
  maxPerHour: number,
  route: Exclude<SenderRoute, { refused: string }>,
  staging: Extract<ReturnType<typeof prepareStagingDelivery>, { ok: true }>["value"],
  recipient: SessionRow | null,
  localCard: string | null,
): { id: number; addr: string } | { exit: number } {
  const addr =
    localCard !== null
      ? "owner"
      : staging?.event.kind === "staging.retry"
        ? (recipient?.session_id ?? route.to)
        : route.to;
  const ownerDefault = ownerDefaultOf(a);
  // To the owner an ask's `--kind` is its ask kind; the default is `owner-decision` for that class.
  const toOwnerAsk = verb === "ask" && addr === "owner" && localCard === null;
  const askKind = askKindOf(a, toOwnerAsk, verb === "ask");
  const kindRefusal = askKindRefusal(askKind, addr);
  if (kindRefusal !== null) return { exit: refuse(deps, verb, kindRefusal.error, kindRefusal.fix) };
  const sent = storeSend(store, deps, verb, {
    type: verb === "tell" ? "message" : "ask",
    from: deps.sendAs ?? caller.from,
    to: addr,
    // The push rules see the text as typed: trimming would change line 1 and the length.
    text: routedText(staging, addr === "owner", a),
    replyTo: a.replyTo,
    cardId: localCard ?? staging?.card ?? a.cardId,
    localQuestion: localCard !== null,
    urgency: a.urgency,
    // The kind travels only inside the process; no flag or variable sets it.
    messageKind: deps.messageKind,
    messageClass: a.messageClass,
    maxPerHour,
    push: {
      owner_default: ownerDefault,
      ask_kind: askKind,
      idempotency_key: verb === "ask" ? a.key : undefined,
      class: a.pushClass,
      push_kind: toOwnerAsk || askKind !== undefined ? undefined : a.pushKind,
      owner_must_clear: a.ownerMustClear,
    },
  });
  if ("exit" in sent) return sent;
  answerNeedsAsOwner(store, caller, deps, a.rawText);
  if (staging !== null)
    store.appendEvent(staging.event.kind, { ...staging.event.data, message: sent.id });
  if (route.routedFrom !== undefined)
    store.appendEvent("ask.routed", { message: sent.id, routed_from: route.routedFrom });
  store.noteEngineerAsk(sent.id);
  return { id: sent.id, addr };
}

/** Types the stored message into the target's prompt; the exit code, with the queued fallback. */
async function typePane(
  deps: CliDeps,
  deliverTo: typeof deliver,
  verb: string,
  target: string,
  stored: number,
): Promise<number> {
  const result = await typeInto(deps, verb, target, stored);
  if (result === null) {
    deps.out("typed\n");
    return EXIT_OK;
  }
  if ("failed" in result) {
    const { step, detail } = result.failed;
    deps.err(
      `${step} failed: ${detail.replace(/[\r\n]/g, " ")}; the text may be in the input box; read the pane before you retry\n`,
    );
    return EXIT_FAIL;
  }
  deps.out(`not typed: ${result.refused}; queued\n`);
  await deliverTo(deps, verb, target);
  return EXIT_FAIL;
}

/** True when the store kept the ask as read: a repeat of an answered ask. */
function isRepeatAsk(store: Store, verb: "tell" | "ask", id: number): boolean {
  return verb === "ask" && store.getMessage(id)?.acked_at != null;
}

/** The wait with its target and owner resolved by the address rules, and the project of the target. */
function resolveWait(
  store: Store,
  projects: readonly string[],
  caller: Caller,
  wait: Wait,
): Result<Wait, string> {
  const to = routeOf(store, projects, caller, wait.to, undefined);
  if (!to.ok) return to;
  const owner = routeOf(store, projects, caller, wait.owner, undefined);
  if (!owner.ok) return owner;
  const project = to.value.startsWith("tl:")
    ? to.value.slice(3)
    : (store.getSession(caller.from)?.project ?? "");
  if (project === "") return err("no project for this wait");
  return ok({ ...wait, to: to.value, owner: owner.value, project });
}

/** Handles a `tell` that carries wait flags; the exit code, or null for an ordinary send. */
function sendWait(verb: string, a: SendArgs, usage: string, deps: CliDeps): number | null {
  const wait = waitOfArgs(a);
  if (wait === undefined || verb !== "tell") return null;
  if (typeof wait === "string") {
    deps.err(`devd ${verb}: ${wait}\n${usage}`);
    return EXIT_USAGE;
  }
  return withCallerForSend(deps, verb, ({ store, projects }, caller) => {
    const resolved = resolveWait(store, projects, caller, wait);
    if (!resolved.ok) {
      deps.err(`devd ${verb}: refused: ${resolved.error}\n`);
      return EXIT_FAIL;
    }
    const fresh = store.atomicallyNow(() => recordWait(store, resolved.value));
    deps.out(`waiting ${wait.prerequisite}${fresh ? "" : " (unchanged)"}\n`);
    return EXIT_OK;
  });
}

/** The exit code of a send refused by its arguments or recorded as a wait; null for an ordinary send. */
function sendEarly(verb: string, a: SendArgs, usage: string, deps: CliDeps): number | null {
  const bad = argError(verb, a, usage);
  if (bad === null) return sendWait(verb, a, usage, deps);
  deps.err(bad.text);
  return bad.code;
}

/** Prints what a judged send says; false when the message will not be read. */
function report(deps: CliDeps, verb: string, judged: SendJudgment): boolean {
  if (judged.resume !== null) deps.out(`${judged.resume}\n`);
  if (judged.refused === null) return true;
  deps.err(`devd ${verb}: ${judged.refused}\n`);
  return false;
}

function send(verb: "tell" | "ask", usage: string, deliverTo = deliver) {
  return async (args: readonly string[], deps: CliDeps): Promise<number> => {
    if (args[0] === "lead" && args.length > 1 && (args[1] ?? "").trim() === "")
      return refuse(deps, verb, "empty text", "give nonempty text after lead");
    const parsed = parseSend(verb, args);
    if (!parsed.ok) {
      deps.err(`devd ${verb}: ${parsed.error}\n${usage}`);
      return EXIT_USAGE;
    }
    const { pane } = parsed.value;
    const early = sendEarly(verb, parsed.value, usage, deps);
    if (early !== null) return early;
    let target: string | null = null;
    let stored = 0;
    let judged: SendJudgment = NOT_JUDGED;
    const code = withCallerForSend(deps, verb, ({ store, projects, maxPerHour }, caller) => {
      const sent = storeFor(store, projects, maxPerHour, caller, deps, verb, parsed.value);
      if ("exit" in sent) return sent.exit;
      stored = sent.id;
      // A repeat of an answered ask is stored read: it wakes nobody, so there is no target.
      target = isRepeatAsk(store, verb, stored) ? null : sent.addr;
      if (!pane) deps.out(queuedLine(verb, stored, store.getSession(caller.from)?.role));
      // The tick's own tells run with `noRecover` and are not judged here; `--pane` has its own refusal.
      if (target !== null && !pane && deps.noRecover !== true)
        judged = judgeSend(store, target, parsed.value.text, parsed.value.replyTo);
      return EXIT_OK;
    });
    if (code === EXIT_OK && !report(deps, verb, judged)) return EXIT_FAIL;
    if (target === null) return code;
    // Tick delivers durable messages; only --pane types immediately.
    if (!pane) return code;
    return typePane(deps, deliverTo, verb, target, stored);
  };
}

/** The longest an HQ call may take: a tell or an answer can resume a session. */
const HQ_CALL_MS = 120_000;

/**
 * Runs a command on HQ when this machine is a worker and the call is in a session: HQ holds
 * every message, so the worker keeps none. HQ's output and exit code reach the caller
 * unchanged. Otherwise the command runs on the local store.
 */
export function viaHq(
  name: string,
  local: (args: readonly string[], deps: CliDeps) => number | Promise<number>,
): (args: readonly string[], deps: CliDeps) => Promise<number> {
  return async (args, deps) => {
    const hq = hqCallOf(deps);
    if (hq === null) return local(args, deps);
    const res = await hq([name, ...args], { timeoutMs: HQ_CALL_MS });
    if (!res.ok) {
      deps.err(`devd ${name}: cannot reach HQ: ${describeHqError(res.error)}\n`);
      return EXIT_FAIL;
    }
    if (res.value.stdout !== "") deps.out(res.value.stdout);
    if (res.value.stderr !== "") deps.err(res.value.stderr);
    return res.value.exitCode ?? EXIT_FAIL;
  };
}

/** `devd tell <to> <text> [--pane | --reply-to <id>]`. */
export const tellCommand = viaHq("tell", send("tell", TELL_USAGE));
/** `tellCommand` with its own delivery step, for tests. */
export const tellCommandWith = (deliverTo: typeof deliver) =>
  viaHq("tell", send("tell", TELL_USAGE, deliverTo));
/** `devd ask <to> <question> [--reply-to <id>]`. */
export const askCommand = viaHq("ask", send("ask", ASK_USAGE));
/** `askCommand` with its own delivery step, for tests. */
export const askCommandWith = (deliverTo: typeof deliver) =>
  viaHq("ask", send("ask", ASK_USAGE, deliverTo));

/** The flags of `devd answer`. */
const ANSWER_FLAG_OPTIONS: ParseArgsOptionsConfig = {
  "owner-prompt": { type: "string" },
  "as-owner": { type: "boolean" },
  kind: { type: "string" },
};

const AnswerFlags = z.strictObject({
  "as-owner": z.boolean().optional(),
  kind: z.literal("local-work").optional(),
  "owner-prompt": z
    .string()
    .regex(/^[1-9][0-9]*$/, "an owner prompt id is a whole number")
    .transform(Number)
    .optional(),
});

/**
 * The owner prompt link of an answer, from the session that answers. Null: no link. A string
 * is the refusal: capture is off. The store checks that the prompt is a row of this session.
 */
export function ownerPromptLink(
  env: Readonly<Record<string, string | undefined>>,
  promptId: number | undefined,
  sessionId: string,
): { readonly prompt_id: number; readonly session_id: string } | string | null {
  if (promptId === undefined) return null;
  if (!readOwnerPromptPolicy(devdHome(env)).capture)
    return "--owner-prompt is refused: owner prompt capture is off";
  return { prompt_id: promptId, session_id: sessionId };
}

/** `devd answer <msg-id> <text> [--owner-prompt <prompt-id>]`. */
export const answerCommand = viaHq("answer", (args, deps) => answerLocal(args, deps, deliver));
/** `answerCommand` with its own delivery step, for tests. */
export const answerCommandWith = (deliverTo: typeof deliver) =>
  viaHq("answer", (args, deps) => answerLocal(args, deps, deliverTo));

/** `devd answer --as-owner`: the EM stores the owner's reply. False: refused, and told why. */
function answerAsOwner(
  store: Store,
  caller: Caller,
  id: number,
  text: string,
  deps: CliDeps,
): boolean {
  let refusal: string | null = null;
  const role = store.getSession(caller.from)?.role;
  if (role === "operator")
    refusal = "--as-owner is refused: the session at em answers for the owner, not the operator";
  else if (role !== "em") refusal = "--as-owner is refused: only the em session may use it";
  const res = refusal === null ? store.answerAsOwner(id, text) : 0;
  if (res === "answered") refusal = `refused: ask ${id} is already answered`;
  else if (res === "not-an-owner-ask") refusal = `refused: message ${id} is not an ask to owner`;
  if (refusal !== null) {
    deps.err(`devd answer: ${refusal}\n`);
    return false;
  }
  deps.out(`answered ${id}\n`);
  return true;
}

function storeAnswer(
  store: Store,
  caller: Caller,
  id: number,
  text: string,
  link: Exclude<ReturnType<typeof ownerPromptLink>, string>,
  pushKind: string | undefined,
): string | null {
  const staged = prepareStagingAnswer(store, {
    id,
    text,
    sender: store.getSession(caller.from),
    pushKind,
  });
  if (!staged.ok) return staged.error;
  const delivery = staged.value;
  const stored = store.answerMessage(id, caller.from, delivery?.text ?? text, link);
  if (!stored.ok) return describeMessageRefusal(stored.error);
  if (delivery !== null)
    store.appendEvent(delivery.event.kind, { ...delivery.event.data, message: stored.value });
  resetSpecSeriesOnAnswer(store, id, stored.value, caller.from);
  return null;
}

/**
 * The refusal of a manager's answer to an ask that the block decider decides now, or null. The
 * owner may always answer. The hold ends with the decider's result, its failure or its time limit.
 */
function deciderRefusal(store: Store, caller: Caller, id: number, now: number): string | null {
  if (caller.from === "owner") return null;
  const role = store.getSession(caller.from)?.role;
  if (!mayActAs(role, "tl") || !deciderHolds(store, id, now)) return null;
  return `ask ${id} is decided by the block decider now; it goes to the manager when the decider does not settle it`;
}

async function answerLocal(
  args: readonly string[],
  deps: CliDeps,
  _deliverTo: typeof deliver,
): Promise<number> {
  const parsed = parseCommand(
    args,
    ANSWER_FLAG_OPTIONS,
    AnswerFlags,
    z.tuple([MsgId, z.string().trim().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd answer: ${parsed.error}\n${ANSWER_USAGE}`);
    return EXIT_USAGE;
  }
  const [id, text] = parsed.value.positionals;
  let target: string | null = null;
  let judged: SendJudgment = NOT_JUDGED;
  const code = withCaller(deps, "answer", ({ store }, caller) => {
    const markGone = (): void => {
      target = store.getMessage(id)?.from_addr ?? null;
      // The tick's own answers run with `noRecover` and are not judged here.
      if (target !== null && deps.noRecover !== true) judged = judgeSend(store, target, text, id);
    };
    if (parsed.value.flags["as-owner"] === true) {
      const stored = answerAsOwner(store, caller, id, text, deps);
      if (stored) markGone();
      return stored ? EXIT_OK : EXIT_FAIL;
    }
    const held = deciderRefusal(store, caller, id, deps.clock.now());
    if (held !== null) {
      deps.err(`devd answer: refused: ${held}\n`);
      return EXIT_FAIL;
    }
    const link = ownerPromptLink(deps.env, parsed.value.flags["owner-prompt"], caller.from);
    if (typeof link === "string") {
      deps.err(`devd answer: ${link}\n`);
      return EXIT_FAIL;
    }
    const { kind: pushKind } = parsed.value.flags;
    const refusal = store.atomicallyNow(() => storeAnswer(store, caller, id, text, link, pushKind));
    if (refusal !== null) {
      deps.err(`devd answer: refused: ${refusal}\n`);
      return EXIT_FAIL;
    }
    deps.out(`answered ${id}\n`);
    markGone();
    return EXIT_OK;
  });
  // A gone asker is not restarted by an answer: the sender is told how to deliver it.
  if (code === EXIT_OK && !report(deps, "answer", judged)) return EXIT_FAIL;
  return code;
}

function refusedLine(r: RefusedPush): string {
  return `refused ${r.id}  ${new Date(r.at).toISOString()}  ${r.sender} -> owner  ${r.kind ?? "-"}  ${r.reason}  ${r.text}`;
}

function refusedListing(rows: readonly RefusedPush[], json: boolean): string {
  if (json) return `${JSON.stringify({ refused_pushes: rows }, null, 2)}\n`;
  return rows.length === 0 ? "no refused pushes\n" : `${rows.map(refusedLine).join("\n")}\n`;
}

const InboxFlags = z.strictObject({
  json: z.boolean().optional(),
  "from-parent": z.boolean().optional(),
  peek: z.boolean().optional(),
  records: z.boolean().optional(),
  since: z.string().optional(),
});
const MessagesFlags = z.strictObject({
  json: z.boolean().optional(),
  refused: z.boolean().optional(),
  "open-owner": z.boolean().optional(),
});

const inboxViaHq = viaHq("inbox", inboxLocal);

/** `devd inbox [--json | --wait]`. */
export const inboxCommand = (args: readonly string[], deps: CliDeps): Promise<number> =>
  args.includes("--wait") ? inboxWait(args, deps) : inboxViaHq(args, deps);

/** The time between two checks of a wait. */
const WAIT_POLL_MS = 1_000;

/** The per-session wait lock, or the exit code to return: the "a wait is already active" line when another wait holds it. */
async function takeWaitLock(deps: CliDeps, session: string): Promise<Lock | number> {
  const dir = join(devdHome(deps.env), "waits");
  mkdirSync(dir, { recursive: true });
  const lock = await acquireLock(
    join(dir, `${encodeURIComponent(session)}.lock`),
    { timeoutMs: 0 },
    { clock: deps.clock, label: "inbox --wait" },
  );
  if (lock.ok) return lock.value;
  if (lock.error.kind === "held") {
    deps.out("waiting: a wait is already active; end the turn\n");
    return EXIT_OK;
  }
  deps.err("devd inbox: cannot take the wait lock\n");
  return EXIT_FAIL;
}

/**
 * Polls until a message is due for the session or the limit ends. The output lists every
 * pending message, due or held, and acks none.
 */
async function waitLoop(
  store: Store,
  caller: Caller,
  limitMs: number,
  deps: CliDeps,
): Promise<number> {
  const deadline = deps.clock.now() + limitMs;
  const row = store.getSession(caller.from);
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  const config = loaded.ok ? loaded.value : {};
  for (;;) {
    const now = deps.clock.now();
    // A session that is not a standing one has no due rule: any pending message is due.
    const { pending, due } =
      row !== null && mayActAs(row.role, "tl")
        ? dueMail(store, row, config, now)
        : (() => {
            const all = store.pendingMessages(caller.owned);
            return { pending: all, due: all };
          })();
    const atLimit = limitMs > 0 && now >= deadline;
    if (due.length > 0 || atLimit) {
      // At the limit a held message is pending: list it, do not hide it.
      deps.out(listing(pending, false, readerOf(store, caller, deps)));
      return EXIT_OK;
    }
    await deps.clock.sleep(WAIT_POLL_MS);
  }
}

const WaitFlags = z.strictObject({ wait: z.boolean() });

/** `devd inbox --wait`: HQ only. Holds a per-session file lock while it runs. */
async function inboxWait(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, { wait: { type: "boolean" } }, WaitFlags, z.tuple([]));
  if (!parsed.ok) {
    deps.err(`devd inbox: ${parsed.error}\n${INBOX_USAGE}`);
    return EXIT_USAGE;
  }
  if (hqCallOf(deps) !== null) {
    deps.err("devd inbox: --wait runs on HQ only; this machine is a worker\n");
    return EXIT_FAIL;
  }
  const opened = open(deps, "inbox");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened;
  try {
    const caller = callerOf(deps.env, store);
    if (!caller.ok) {
      deps.err(`devd inbox: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const config = loadConfig(join(devdHome(deps.env), "config.json"));
    const limitMs = (config.ok ? inboxWaitMinutes(config.value) : 0) * 60_000;
    const lock = await takeWaitLock(deps, caller.value.from);
    if (typeof lock === "number") return lock;
    try {
      return await waitLoop(store, caller.value, limitMs, deps);
    } finally {
      lock.release();
    }
  } finally {
    store.close();
  }
}

/** Why `--since` is refused, or null: it needs `--records` and a whole number of minutes. */
function sinceRefusal(records: boolean, since: string | undefined): string | null {
  if (since === undefined) return null;
  if (!records) return "--since needs --records";
  return /^[1-9]\d*$/.test(since) ? null : "--since must be a whole number of minutes";
}

/** `devd inbox --records`: lists the records stored for the caller and acks nothing. */
function inboxRecords(
  store: Store,
  caller: Caller,
  deps: CliDeps,
  since: string | undefined,
  json: boolean | undefined,
): number {
  const from = since === undefined ? null : deps.clock.now() - Number(since) * 60_000;
  const stored = store.recordMessages(caller.owned, from);
  deps.out(listing(stored, json === true, readerOf(store, caller, deps)));
  return EXIT_OK;
}

function inboxLocal(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    {
      json: { type: "boolean" },
      "from-parent": { type: "boolean" },
      peek: { type: "boolean" },
      records: { type: "boolean" },
      since: { type: "string" },
    },
    InboxFlags,
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err(`devd inbox: ${parsed.error}\n${INBOX_USAGE}`);
    return EXIT_USAGE;
  }
  const { records, since } = parsed.value.flags;
  const sinceError = sinceRefusal(records === true, since);
  if (sinceError !== null) {
    deps.err(`devd inbox: ${sinceError}\n${INBOX_USAGE}`);
    return EXIT_USAGE;
  }
  const { flags } = parsed.value;
  return withCaller(deps, "inbox", ({ store }, caller) =>
    records === true
      ? inboxRecords(store, caller, deps, since, flags.json)
      : inboxPending(store, caller, deps, flags),
  );
}

/** True for an open ask that the block decider decides now. */
const deciderOwns = (store: Store, m: MessageRow, now: number): boolean =>
  m.type === "ask" && m.acked_at === null && deciderHolds(store, m.id, now);

/** `devd inbox`: lists the pending messages of the caller, and acks them unless `--peek`. */
function inboxPending(
  store: Store,
  caller: Caller,
  deps: CliDeps,
  flags: z.infer<typeof InboxFlags>,
): number {
  const rows = store.pendingMessages(caller.owned);
  const json = flags.json === true;
  // The Engineer's ship check on a worker reads this flag: HQ alone can name a sender's role.
  const me = store.getSession(caller.from);
  const shown =
    json && flags["from-parent"] === true && me?.role === "engineer" && me.card_id !== null
      ? rows.map((m) => ({
          ...m,
          from_parent: isParentSender(store, me.card_id ?? "", m.from_addr),
        }))
      : rows;
  const now = deps.clock.now();
  const reader = json
    ? undefined
    : { ...readerOf(store, caller, deps), decided: (m: MessageRow) => deciderOwns(store, m, now) };
  // Held owner messages stay unread for the owner, so only a peek lists them.
  const peek = flags.peek === true;
  const held = peek ? heldFor(store, caller) : [];
  deps.out(listing([...shown, ...held], json, reader));
  if (!json && rows.length > 0 && caller.from !== "owner") {
    const context = continuationLines(resumeInstruction(store, caller.from));
    if (context.length > 0) deps.out(`${context.join("\n")}\n`);
  }
  return peek ? EXIT_OK : ackShown(store, caller, rows, deps);
}

/** Acks the rows `devd inbox` just printed, for the calling session only. */
function ackShown(
  store: Store,
  caller: Caller,
  rows: readonly MessageRow[],
  deps: CliDeps,
): number {
  if (rows.length === 0) return EXIT_OK;
  const acked = store.ackMessages(
    rows.map((m) => m.id),
    caller.owned,
  );
  if (acked.ok) return EXIT_OK;
  deps.err(`devd inbox: refused: ${describeMessageRefusal(acked.error)}\n`);
  return EXIT_FAIL;
}

/**
 * With an owner transport, the tech lead messages to the owner that the poll holds back while
 * an EM runs, listed for the EM. When the EM reads the owner address, its own list has them.
 */
function heldFor(store: Store, caller: Caller): MessageRow[] {
  if (store.getSession(caller.from)?.role !== "em" || store.emReadsOwnerAfter() !== null) return [];
  return store.pendingMessages(["owner"]).filter((m) => m.from_addr.startsWith("tl:"));
}

/** `devd ack <id>...`. */
export const ackCommand = viaHq("ack", ackLocal);

function ackLocal(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { reason: { type: "string" } },
    z.strictObject({ reason: z.string().trim().min(1).optional() }),
    z.array(MsgId).min(1),
  );
  if (!parsed.ok) {
    deps.err(`devd ack: ${parsed.error}\n${ACK_USAGE}`);
    return EXIT_USAGE;
  }
  const ids = parsed.value.positionals;
  const reason = parsed.value.flags.reason;
  return withCaller(deps, "ack", ({ store }, caller) => {
    const res = store.ackMessages(ids, caller.owned);
    if (!res.ok) {
      deps.err(`devd ack: refused: ${describeMessageRefusal(res.error)}\n`);
      return EXIT_FAIL;
    }
    if (reason !== undefined) {
      const closed = store.closeOwnerRequests(ids, reason);
      if (!closed.ok) {
        deps.err(`devd ack: refused: ${describeMessageRefusal(closed.error)}\n`);
        return EXIT_FAIL;
      }
    }
    deps.out(`acked ${ids.join(" ")}\n`);
    return EXIT_OK;
  });
}

/** The open messages to the owner: each with its card, its age and the sessions it holds up. */
function openOwnerListing(store: Store, now: number, json: boolean): string {
  const rows = store.openOwnerMessages().map((m) => ({
    id: m.id,
    card_id: m.card_id,
    age: ownerWaitAge(now - m.created_at),
    created_at: m.created_at,
    text: m.text,
    sessions: store
      .listSessions()
      .filter((s) => m.card_id !== null && s.card_id === m.card_id && s.status !== "gone")
      .map((s) => s.name),
  }));
  if (json) return `${JSON.stringify(rows)}\n`;
  if (rows.length === 0) return "no open owner messages\n";
  return `${rows
    .map(
      (r) =>
        `${r.id}  card ${r.card_id ?? "-"}  ${r.age}  holds up: ${r.sessions.join(", ") || "-"}  ${ownerWaitText(r.text)}`,
    )
    .join("\n")}\n`;
}

/** `devd messages <session> [--json]`. */
export const messagesCommand = viaHq("messages", messagesLocal);

function messagesLocal(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    {
      json: { type: "boolean" },
      refused: { type: "boolean" },
      "open-owner": { type: "boolean" },
    },
    MessagesFlags,
    z.tuple([z.string().min(1)]).or(z.tuple([])),
  );
  if (!parsed.ok) {
    deps.err(`devd messages: ${parsed.error}\n${MESSAGES_USAGE}`);
    return EXIT_USAGE;
  }
  const [key] = parsed.value.positionals;
  const json = parsed.value.flags.json === true;
  const refusedOnly = parsed.value.flags.refused === true;
  const openOwner = parsed.value.flags["open-owner"] === true;
  if (key === undefined && !refusedOnly && !openOwner) {
    deps.err(`devd messages: a session is needed\n${MESSAGES_USAGE}`);
    return EXIT_USAGE;
  }
  return withCaller(deps, "messages", ({ store, projects }) => {
    if (openOwner) {
      deps.out(openOwnerListing(store, deps.clock.now(), json));
      return EXIT_OK;
    }
    const addrs = key === undefined ? ok(undefined) : addressesOf(key, store, projects);
    if (!addrs.ok) {
      deps.err(`devd messages: refused: ${addrs.error}\n`);
      return EXIT_FAIL;
    }
    if (refusedOnly) {
      deps.out(refusedListing(store.refusedPushes(addrs.value), json));
      return EXIT_OK;
    }
    deps.out(listing(store.messagesOf(addrs.value ?? []), json));
    return EXIT_OK;
  });
}

const OWNER_USAGE = `usage: devd owner [--count] [--all]
       devd owner close <id> [--note <text>]
       devd owner withdraw <id>

Lists the live requests to the owner (an ask or a BLOCKED message from the last 7 days), oldest first, with id, card, age and text. A repeated
alert of one kind and session shows once, with a count and every id.

  --count  print only the number of open requests
  --all    list every open owner message of any kind and age
  close    close one request; the note goes to its sender
  withdraw close an open request you sent yourself; any other session is refused
`;

/** The key that folds repeats: sender, kind and session of an audit alert; else sender, card and text. */
function foldKey(m: MessageRow): string {
  const audit = /^devd audit: ([^\s:(]+)(?: \(([^)]*)\))?:/.exec(m.text);
  return audit === null
    ? `${m.from_addr}\n${m.type}\n${m.card_id}\n${m.text}`
    : `${m.from_addr}\n${audit[1]}\n${audit[2]}`;
}

/** The open requests to the owner, repeats folded; each group holds its messages oldest first. */
function foldedRequests(rows: readonly MessageRow[]): MessageRow[][] {
  const groups = new Map<string, MessageRow[]>();
  for (const m of rows) groups.set(foldKey(m), [...(groups.get(foldKey(m)) ?? []), m]);
  return [...groups.values()];
}

/** The owner need of a stuck chief of staff, shown with the open requests; at most one is open. */
const cosNeeds = (store: Store): OwnerNeed[] => unmetOwnerNeeds(store).filter(isCosNeed);

function ownerListing(store: Store, now: number, all: boolean): string {
  const cutoff = now - OWNER_RECENT_MS;
  const lines = foldedRequests(store.openOwnerMessages(all ? undefined : cutoff)).flatMap((g) => {
    const first = g[0];
    const last = g[g.length - 1];
    if (first === undefined || last === undefined) return [];
    return [
      {
        ids: g.map((m) => m.id),
        card_id: first.card_id ?? null,
        age: ownerWaitAge(now - first.created_at),
        count: g.length,
        text: last.text.replace(/\s+/g, " "),
      },
    ];
  });
  const hidden = all ? 0 : store.countOlderOwnerRequests(cutoff);
  const body = lines.map(
    (r) =>
      `${r.ids.join(",")}  card ${r.card_id ?? "-"}  ${r.age}  ${r.count > 1 ? `x${r.count}  ` : ""}${r.text}`,
  );
  for (const n of cosNeeds(store))
    body.push(`need ${n.id}  card ${n.card}  ${ownerWaitAge(now - n.at)}  ${n.what}`);
  if (hidden > 0) body.push(`${hidden} older open requests hidden; run devd owner --all`);
  if (body.length === 0) return "no open requests\n";
  return `${body.join("\n")}\n`;
}

/** The count (with `count`) or the listing of the open requests to the owner. */
function ownerOutput(store: Store, now: number, count: boolean, all: boolean): string {
  if (!count) return ownerListing(store, now, all);
  const messages = store.openOwnerMessages(all ? undefined : now - OWNER_RECENT_MS).length;
  return `${messages + cosNeeds(store).length}\n`;
}

/** `devd owner withdraw <id>`: the sender closes its own open request; any other caller is refused. */
function withdrawLocal(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([MsgId]));
  if (!parsed.ok) {
    deps.err(`devd owner: ${parsed.error}\n${OWNER_USAGE}`);
    return EXIT_USAGE;
  }
  const [id] = parsed.value.positionals;
  return withCaller(deps, "owner", ({ store }, caller) => withdrawRequest(store, caller, id, deps));
}

function withdrawRequest(store: Store, caller: Caller, id: number, deps: CliDeps): number {
  const m = store.getMessage(id);
  if (m === null || !caller.owned.includes(m.from_addr)) {
    deps.err("devd owner: refused: only the sender of a request may withdraw it\n");
    return EXIT_FAIL;
  }
  const res = store.closeOwnerMessage(id);
  if (typeof res === "string") {
    deps.err(`devd owner: refused: request ${id} is ${res === "closed" ? "not open" : res}\n`);
    return EXIT_FAIL;
  }
  deps.out(`withdrawn ${id}\n`);
  return EXIT_OK;
}

/**
 * Why `from` may not close the owner request `id`, or null. The owner and an EM may close any open
 * request. The chief of staff may close one that the owner has answered.
 */
function ownerCloseRefusal(store: Store, from: string, id: number): string | null {
  if (from === "owner") return null;
  const role = store.getSession(from)?.role;
  const cos =
    chiefWithoutPowers(role, store.operatorOn, store.isChiefAlone()) || role === "operator";
  if (role === "em" && !cos) return null;
  if (cos && store.ownerAnswered(id)) return null;
  return role === "operator"
    ? "devd owner: refused: only the owner or the session at em may close a request"
    : "devd owner: refused: only the owner or the em may close a request";
}

/** `devd owner [--count] [--all] | close <id> [--note <text>]]`. */
export const ownerCommand = viaHq("owner", ownerLocal);

function ownerLocal(args: readonly string[], deps: CliDeps): number {
  if (args[0] === "withdraw") return withdrawLocal(args.slice(1), deps);
  const flags: ParseArgsOptionsConfig = {
    count: { type: "boolean" },
    all: { type: "boolean" },
    note: { type: "string" },
  };
  const parsed = parseCommand(
    args,
    flags,
    z.strictObject({
      count: z.boolean().optional(),
      all: z.boolean().optional(),
      note: z.string().trim().min(1).optional(),
    }),
    z.tuple([]).or(z.tuple([z.literal("close"), MsgId])),
  );
  if (!parsed.ok) {
    deps.err(`devd owner: ${parsed.error}\n${OWNER_USAGE}`);
    return EXIT_USAGE;
  }
  const { count, all, note } = parsed.value.flags;
  const close = parsed.value.positionals[1];
  if (close === undefined && note !== undefined) {
    deps.err(`devd owner: --note needs close\n${OWNER_USAGE}`);
    return EXIT_USAGE;
  }
  return withCaller(deps, "owner", ({ store }, caller) => {
    if (close === undefined) {
      deps.out(ownerOutput(store, deps.clock.now(), count === true, all === true));
      return EXIT_OK;
    }
    const refusal = ownerCloseRefusal(store, caller.from, close);
    if (refusal !== null) {
      deps.err(`${refusal}\n`);
      return EXIT_FAIL;
    }
    const res = store.closeOwnerMessage(close);
    if (typeof res === "string") {
      deps.err(`devd owner: refused: request ${close} is ${res === "closed" ? "not open" : res}\n`);
      return EXIT_FAIL;
    }
    if (note !== undefined)
      store.addMessage({
        kind: "owner-line",
        type: "message",
        from: "owner",
        to: res.from_addr,
        text: note,
      });
    deps.out(`closed ${close}\n`);
    return EXIT_OK;
  });
}
