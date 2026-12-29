import { z } from "zod";
import { CardId } from "../core/ids.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { parseStopCondition, STOP_FORMS, type StopCondition } from "../core/wait-until.ts";
import { callerOf } from "../messages/address.ts";
import { askOfProposal, getProposal } from "../tick/proposal.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { open } from "./message-delivery.ts";
import { viaHq } from "./messages.ts";

const MAX_MINUTES = 240;

const USAGE = `usage: devd waiting "<what>" [--until <condition>] [--minutes <n>]

  <what>        what the Engineer waits for
  --until <c>   what ends the wait; devd resumes the session when it holds. With none, devd
                asks the lead of the project <what> and waits for its reply (reply:<ask id>). One of:
                ${STOP_FORMS.join(", ")}
                command:<name> holds when a command <name> of this card ends after this call
                deploy:<env>@<commit> holds when the environment of project <env> shows the commit
                time:<epoch seconds> holds when that time has passed
  --minutes <n> also end the wait after this long, at most ${MAX_MINUTES}; with none, only the condition ends it

Records the wait on the Engineer's session and sends no message. The tick stops the session and
resumes it, once, when the condition holds or the time passes. With no condition the call sends one
ask to the lead of the project and waits for its reply. Only an Engineer session may run it.
`;

const Minutes = z
  .string()
  .regex(/^[1-9]\d*$/, "--minutes must be a positive whole number")
  .transform(Number);

const limitOf = (minutes: number | null): string =>
  minutes === null ? "" : ` (at most ${minutes} minutes)`;

/** A wait with no condition: one ask to the lead of the project, and a wait for its reply. */
function askAndWait(
  store: Store,
  row: SessionRow,
  reason: string,
  minutes: number | null,
  deps: CliDeps,
): number {
  if (row.verifier === true) {
    deps.err("devd waiting: refused: a verifier session has no lead to ask; give --until\n");
    return EXIT_FAIL;
  }
  if (row.project === null || row.project === "") {
    deps.err("devd waiting: refused: the session has no project, so there is no lead to ask\n");
    return EXIT_FAIL;
  }
  const lead = `tl:${row.project}`;
  const ask = store.setReplyWait(row.session_id, lead, reason, minutes);
  deps.out(`waiting: ${reason} until reply:${ask} (ask ${ask} to ${lead})${limitOf(minutes)}\n`);
  return EXIT_OK;
}

/** Why the stored state does not hold the thing a `command:` or `reply:` wait names, or null. */
function conditionRefusal(store: Store, row: SessionRow, c: StopCondition): string | null {
  const card = row.card_id;
  const { kind: waitKind, ref } = c;
  if (waitKind === "command" && (card === null || !store.commandInFlight(CardId.parse(card), ref)))
    return `no ${ref} run is in flight for ${card ?? "this session"}; start it, then wait`;
  if (waitKind !== "reply" || store.getMessage(Number(ref))?.type === "ask") return null;
  const proposal = getProposal(store, Number(ref));
  const ask = proposal === null ? null : askOfProposal(store, proposal.id);
  const named =
    ask === null ? "" : `; it is a proposal, and its ask is ${ask}: use --until reply:${ask}`;
  return `${ref} is not an ask, and no reply can answer it${named}`;
}

/** `devd waiting "<what>" [--minutes <n>]`, run on the store of this machine. */
function waitingLocal(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    { minutes: { type: "string" }, until: { type: "string" } },
    z.strictObject({ minutes: Minutes.optional(), until: z.string().optional() }),
    z.tuple([z.string().trim().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd waiting: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const until = parsed.value.flags.until;
  if (until !== undefined && parseStopCondition(until) === null) {
    deps.err(`devd waiting: --until must be one of: ${STOP_FORMS.join(", ")}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const opened = open(deps, "waiting");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.store);
    if (!caller.ok) {
      deps.err(`devd waiting: refused: ${caller.error}\n`);
      return EXIT_FAIL;
    }
    const row = caller.value.kind === "session" ? opened.store.getSession(caller.value.from) : null;
    if (row === null || row.role !== "engineer") {
      deps.err("devd waiting: refused: only an Engineer session can wait\n");
      return EXIT_FAIL;
    }
    const given = parsed.value.flags.minutes;
    const minutes = given === undefined ? null : Math.min(given, MAX_MINUTES);
    const reason = parsed.value.positionals[0];
    if (until === undefined) return askAndWait(opened.store, row, reason, minutes, deps);
    const typed = parseStopCondition(until);
    const why = typed === null ? null : conditionRefusal(opened.store, row, typed);
    if (why !== null) {
      deps.err(`devd waiting: refused: ${why}\n`);
      return EXIT_FAIL;
    }
    opened.store.setWait(row.session_id, reason, minutes, until);
    deps.out(`waiting: ${reason} until ${until}${limitOf(minutes)}\n`);
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}

/** `devd waiting "<what>" [--minutes <n>]`. */
export const waitingCommand = viaHq("waiting", waitingLocal);
