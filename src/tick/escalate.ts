import { DEFAULT_NOTICES_PER_HOUR, EscalationLevel } from "../core/config.ts";
import { sessionExitsFold } from "../core/folds/session-exits.ts";
import { CardId, engineerName, storedKey } from "../core/ids.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import { type EventRow, MAX_PUSH_TEXT, type Store } from "../core/store.ts";
import { TickCallError } from "./calls.ts";
import { TICK_NOTICE_FORMS } from "./forms.ts";
import { downLine } from "./lines.ts";
import type { TellFn } from "./types.ts";

/** What escalation needs of the pass; `report` records a `tick.error` with stage `escalate`. */
type Ctx = {
  readonly store: Store;
  readonly tell: TellFn;
  readonly escalation: {
    readonly to: readonly EscalationLevel[];
    readonly afterTicks: number;
    readonly noticesPerHour?: number;
  };
  readonly life: { readonly clock: { now(): number } };
  readonly tally: { notices: number };
};
type Flag = {
  readonly card: string;
  readonly key: string;
  readonly text: string;
  readonly levels?: readonly EscalationLevel[];
  readonly waitMs?: number;
};
type Report = (card: string | null, error: unknown) => void;

const PREFIX = "devd tick: ";
const HOUR_MS = 3_600_000;

/** The text of a notice: the prefix, then `text` with each control character as a space. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to match them
const CONTROL = /[\u0000-\u001f\u007f]/g;
export function noticeText(text: string): string {
  const clean = text.replace(CONTROL, " ");
  const space = clean.indexOf(" ");
  const rest = space < 1 ? "" : clean.slice(space + 1);
  if (!TICK_NOTICE_FORMS.some((form) => rest.startsWith(form)))
    throw new Error(`a tick notice must have a known form after its first token: ${clean}`);
  return `${PREFIX}${clean}`;
}

/** The notice forms that are about a card and carry no steps of their own. */
const CARD_FORMS: readonly string[] = [
  "is blocked:",
  "is at the review cap limit",
  "ended again after a resume",
  "landed with no closeout",
  "has idle work:",
  "cannot proceed and devd cannot check why:",
  "has been ",
];
/** A machine notice also starts with "has been". */
const MACHINE_FORM = "has been stopped (power state";

/**
 * What the EM does with a notice about a card at level em: read the card and the sessions, then
 * tell the TL. The question that needs the owner goes to em, never to the owner direct, because
 * the operator can read this notice.
 */
export function emSteps(project: string, card: string): string {
  return (
    ` Read the card with devd card show ${card} --body --project ${project} and run devd sessions --json --cached, ` +
    `then tell the TL what to do with devd tell tl:${project} "${card}: <instruction>". ` +
    `When the card, the code and decisions.md do not settle it and it is about spending money, deleting data or changing a decision, ` +
    `send the question to em with devd tell em "${card}: <question>".`
  );
}

/**
 * What to do with an unreachable notice. devd does not know if the session runs or ended, and
 * such a session holds no slot and does not keep its VM up. A notice for the operator names the
 * owner only through `devd tell em`.
 */
export const unreachableSteps = (card: string): string =>
  `On this notice, start a subagent that finds the cause and proposes one action, unless the cause is already known (same VM, same episode). ` +
  `Machine recovery is yours; do not ask the TL to do VM work. ` +
  `The notice reports the last recorded power state, which may be stale; confirm the machine's current state with an authorized live provider read before starting it. ` +
  `Consult and obey current owner decisions and machine-specific restrictions before any provider read or VM action. ` +
  `Never delete a VM unless the owner authorizes it. ` +
  `Check machine slots and the current Engineer cap before recovery; when credentials or spending need the owner's approval, send that item to em with devd tell em. ` +
  `For an unreachable row, devd resume does not start its machine, and devd has no standalone safe start command. ` +
  `If no permitted live read and authorized start path is available, escalate the missing capability or authorization with devd tell em; do not invent a provider command. ` +
  `After an authorized start, do not assume tick or a standalone scan will establish the session state or clear unreachable. ` +
  `If no supported, verified reconciliation can establish the session state, escalate with devd tell em and do not force it gone. ` +
  `Once the session is confirmed gone, you may run devd session rehome ${engineerName(storedKey(card))} --machine <m> only when the destination holds its work and both machines are readable and the command's branch safety checks pass. ` +
  `Then run devd resume ${engineerName(storedKey(card))} when the session can safely resume; preserve unconfirmed work and obey refusals.`;

/** The phrase of a notice right after its first token. */
const formOf = (notice: string): string => {
  const body = notice.slice(PREFIX.length);
  return body.slice(body.indexOf(" ") + 1);
};

/** The steps that go with a notice at level em: its own for an unreachable card, the shared ones for a card form, none otherwise. */
function stepsOf(project: string, card: string, notice: string): string {
  const form = formOf(notice);
  if (form.startsWith("is unreachable on")) return ` ${unreachableSteps(card)}`;
  if (form.startsWith(MACHINE_FORM)) return "";
  return CARD_FORMS.some((f) => form.startsWith(f)) ? emSteps(project, card) : "";
}

/**
 * True when the ask behind a `block:<id>` flag is resolved by the state now: the card landed;
 * the newest block of the card has another reason than this one; or the Engineer session is
 * running again after the newest block, with a resume event after it. Other keys are open.
 */
function resolved(ctx: Ctx, flag: Flag): boolean {
  const id = /^block:(\d+)$/.exec(flag.key)?.[1];
  if (id === undefined) return false;
  if (ctx.store.landingCommit(CardId.parse(flag.card)) !== null) return true;
  const blocks = ctx.store.cardEventsOfKind(flag.card, "card.blocked");
  const own = blocks.find((e) => e.id === Number(id));
  const newest = blocks.at(-1);
  if (own === undefined || newest === undefined) return false;
  if (newest.data.reason !== own.data.reason) return true;
  const session = ctx.store
    .listSessions()
    .findLast((r) => r.name === engineerName(storedKey(flag.card)));
  if (session?.status !== "running") return false;
  // An ordered resume event after the block, whoever resumed the session.
  return ctx.store
    .eventsOfKind({ after: newest.id }, "session.resume")
    .some((e) => e.data.session === session.session_id);
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The address a level is told at. */
const addressOf = (level: EscalationLevel, project: string): string =>
  level === "tl" ? `tl:${project}` : level;

/** The flags of a tell that only the owner can clear: the push rules let it through. */
const OWNER_STOP = ["--class", "BLOCKED", "--owner-must-clear"];

/** The delivery command of a level: every level is queued, none is typed into a pane. */
function tellArgs(level: EscalationLevel, project: string, text: string): string[] {
  const args = ["tell", addressOf(level, project), text];
  return level === "owner" ? [...args, ...OWNER_STOP] : args;
}

/** The newest row named `name` is not gone. A name with no row is down. */
function isUp(ctx: Ctx, level: EscalationLevel, project: string): boolean {
  if (level === "owner") return true;
  const name = addressOf(level, project);
  const rows = ctx.store.listSessions().filter((r) => r.name === name);
  const newest = rows[rows.length - 1];
  return newest !== undefined && newest.status !== "gone";
}

/** The key of a down report: the role address and its greatest `session.exit` id, or `none`. */
function downKey(ctx: Ctx, address: string): string {
  const greatest = ctx.store.fold(sessionExitsFold).idByName.get(address);
  return `down:${address}:${greatest ?? "none"}`;
}

const noticesOf = (ctx: Pick<Ctx, "store">, key: string): EventRow[] =>
  ctx.store.eventsWithKey("tick.notice", key);

/** Records a `tick.level-skipped` once per key. */
function skipped(
  ctx: Ctx,
  report: Report,
  key: string,
  level: EscalationLevel,
  address: string,
): void {
  try {
    if (ctx.store.eventExists("tick.level-skipped", { key })) return;
    ctx.store.appendEvent("tick.level-skipped", { key, level, address });
  } catch (e) {
    report(null, message(e));
  }
}

/** The events of `kind` for `project` younger than an hour. Rows with no `project` do not count. */
const recent = (ctx: Ctx, kind: string, project: string): number =>
  ctx.store.countProjectEventsSince(kind, project, ctx.life.clock.now() - HOUR_MS + 1);

/**
 * True when `project` has used its notices for the rolling hour. The first hold in a window
 * tells the owner once; a failed tell or event write is a `tick.error` and is tried again.
 */
async function capped(ctx: Ctx, report: Report, project: string): Promise<boolean> {
  const cap = ctx.escalation.noticesPerHour ?? DEFAULT_NOTICES_PER_HOUR;
  const sent = recent(ctx, "tick.notice", project);
  if (sent < cap) return false;
  if (recent(ctx, "tick.notice-cap", project) > 0) return true;
  try {
    const line = `devd tick cap: ${project} held notices: ${sent} sent in the last hour, cap ${cap}`;
    const res = await ctx.tell(
      ["tell", "owner", line, ...OWNER_STOP],
      undefined,
      undefined,
      "tick-notice-cap",
    );
    if (res.exitCode !== 0) {
      report(
        null,
        `tell owner failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
      return true;
    }
    ctx.store.appendEvent("tick.notice-cap", { project });
  } catch (e) {
    // A tell the pass may not start yet is a deferral: the caller ends the escalation and
    // the next pass sends it. Reported as an error, it would recur for every held flag.
    if (e instanceof TickCallError && e.deferral) throw e;
    report(null, message(e));
  }
  return true;
}

/** The tag the tick puts before a tell to the owner; the push limit counts it. */
export const OWNER_TAG = "BLOCKED: ";
const CUT = " ... (cut)";
const OWNER_MAX = MAX_PUSH_TEXT - OWNER_TAG.length;

/** An owner notice over the push limit is cut to the limit; a refused push is never sent again. */
const bounded = (level: EscalationLevel, text: string): string =>
  level === "owner" && text.length > OWNER_MAX
    ? `${text.slice(0, OWNER_MAX - CUT.length)}${CUT}`
    : text;

/**
 * Once admitted, writes `tick.notice` before delivery. A rejected admission writes nothing;
 * a delivery failure after admission keeps the notice to prevent duplicate sends.
 */
async function notify(
  ctx: Ctx,
  report: Report,
  project: string,
  n: {
    key: string;
    level: EscalationLevel;
    card: string | null;
    text: string;
    kind: MessageKind;
  },
): Promise<boolean> {
  const to = addressOf(n.level, project);
  const notice = noticeText(n.text);
  const steps = n.level === "em" && n.card !== null ? stepsOf(project, n.card, notice) : "";
  const text = bounded(n.level, `${notice}${steps}`);
  if (await capped(ctx, report, project)) return false;
  let written = false;
  try {
    const res = await ctx.tell(
      tellArgs(n.level, project, text),
      () => {
        ctx.store.appendEvent("tick.notice", {
          project,
          key: n.key,
          level: n.level,
          card: n.card,
          to,
          text,
        });
        written = true;
        ctx.tally.notices++;
      },
      undefined,
      n.kind,
    );
    if (res.exitCode !== 0)
      report(
        n.card,
        `tell ${to} failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
  } catch (e) {
    if (e instanceof TickCallError && e.deferral) throw e;
    report(n.card, message(e));
  }
  if (!written) return false;
  return true;
}

/**
 * The first level in `levels` that is up, after reporting each down level before it once.
 * Null when none is up or a report could not be written.
 */
async function target(
  ctx: Ctx,
  report: Report,
  project: string,
  key: string,
  levels: readonly EscalationLevel[],
): Promise<EscalationLevel | null> {
  const down: EscalationLevel[] = [];
  let found: EscalationLevel | null = null;
  for (const level of levels) {
    if (isUp(ctx, level, project)) {
      found = level;
      break;
    }
    down.push(level);
  }
  for (const level of down)
    skipped(ctx, report, `${key}:${level}`, level, addressOf(level, project));
  if (found === null) return null;
  for (const level of down) {
    const address = addressOf(level, project);
    const dkey = downKey(ctx, address);
    skipped(ctx, report, dkey, level, address);
    if (noticesOf(ctx, dkey).some((e) => e.data.level === found)) continue;
    const ok = await notify(ctx, report, project, {
      key: dkey,
      level: found,
      card: null,
      text: downLine(address),
      kind: found === "tl" ? "level-down-lead" : "level-down-em",
    });
    if (!ok) return null;
  }
  return found;
}

/**
 * The trailing `tick.run`s of `project` after `after` whose `flag_keys` hold `key`, counted up
 * to `limit`: the walk stops at `limit` runs and reads pages of `limit + 1` rows.
 */
export function runsWithKey(
  ctx: Pick<Ctx, "store">,
  project: string,
  key: string,
  after: number,
  limit = Number.POSITIVE_INFINITY,
): number {
  if (limit <= 0) return 0;
  let n = 0;
  ctx.store.eachEventNewestFirst(
    "tick.run",
    { project },
    (e) => {
      const keys = e.data.flag_keys;
      if (!Array.isArray(keys) || !keys.includes(key)) return false;
      n++;
      return n < limit;
    },
    after,
    Number.isFinite(limit) ? limit + 1 : undefined,
  );
  return n;
}

/**
 * The levels `flag` may be told at now: all of them at first, then those after the last notice.
 * The list is the flag's own `levels`, else the configured one. With `waitMs` the wait counts
 * from the newest notice of the key; without it, in tick runs. A key with no level left reads
 * no runs.
 */
export function levelsFor(
  ctx: Pick<Ctx, "store" | "escalation" | "life">,
  project: string,
  flag: Flag,
): readonly EscalationLevel[] {
  const { afterTicks } = ctx.escalation;
  const to = flag.levels ?? ctx.escalation.to;
  const key = flag.key;
  const notices = noticesOf(ctx, key);
  const latest = notices[notices.length - 1];
  if (latest === undefined) return to;
  const told = EscalationLevel.safeParse(latest.data.level);
  if (!told.success) return [];
  // A level that has a notice for this key is never used again, whatever the order is now.
  const used = new Set(notices.map((n) => n.data.level));
  const left = to.slice(to.indexOf(told.data) + 1).filter((l) => !used.has(l));
  if (left.length === 0) return [];
  if (flag.waitMs !== undefined) {
    if (ctx.life.clock.now() - latest.at < flag.waitMs) return [];
  } else if (runsWithKey(ctx, project, key, latest.id, afterTicks) < afterTicks) return [];
  return left;
}

/** The kind of a flag notice: one kind for a team lead and one for the EM or the owner. */
const flagKind = (level: EscalationLevel) => (level === "tl" ? "tick-flag-lead" : "tick-flag-em");

/**
 * Tells the right level about each open flag of this pass, once, and moves a flag up the
 * chain when the level that was told leaves it open. Runs before the pass's `tick.run`.
 */
export async function escalate(
  project: string,
  ctx: Ctx,
  flags: readonly Flag[],
  report: Report,
): Promise<void> {
  try {
    // Asks to the owner that nobody answered in time get their default, once.
    ctx.store.resolveOwnerAsksByDefault();
  } catch (e) {
    report(null, message(e));
  }
  const seen = new Set<string>();
  for (const flag of flags) {
    if (seen.has(flag.key)) continue;
    seen.add(flag.key);
    try {
      if (resolved(ctx, flag)) continue;
      const levels = levelsFor(ctx, project, flag);
      const level = await target(ctx, report, project, flag.key, levels);
      if (level === null) continue;
      await notify(ctx, report, project, {
        key: flag.key,
        level,
        card: flag.card,
        text: flag.text,
        kind: flagKind(level),
      });
    } catch (e) {
      if (e instanceof TickCallError && e.deferral) {
        report(flag.card, e);
        break;
      }
      report(flag.card, message(e));
    }
  }
}
