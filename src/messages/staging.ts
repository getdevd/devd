import { err, ok, type Result } from "../core/result.ts";
import { leadHolder } from "../core/stand-in.ts";
import { MAX_PUSH_TEXT, type SessionRow, type Store } from "../core/store.ts";
import {
  type Incident,
  STAGING_FAILURE,
  STAGING_OWNER_REPORT,
  STAGING_RETRY,
  StagingLine,
  stagingIncident,
  stagingObservation,
} from "../pmv/staging-failure.ts";

type Send = {
  text: string;
  /** The text as typed; a send to the owner keeps it. */
  rawText?: string | undefined;
  cardId?: string | undefined;
  incident?: number | undefined;
  evidence?: number | undefined;
  replyTo?: number | undefined;
  pushKind?: string | undefined;
  pane: boolean;
};

type Delivery = {
  card: string;
  text: string;
  event: { kind: string; data: Record<string, unknown> };
  /** True when `text` is the sender's own text with its reference line: it is stored as it is. */
  kept?: boolean;
};

const STAGING_DIAGNOSTIC = "staging.diagnostic";

const selectIncident =
  "use --incident with the verifier's staging incident (and --evidence when available)";
const diagnosticText =
  /^\s*(?:do not (?:retry|rerun) staging[.!]\s*)?(?:inspect|investigate|diagnose|check)\b/i;
const stageText = /\b(?:staging|post[- ]deploy(?:ment)?)\b/i;

function named(text: string, value: string): boolean {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "i").test(text);
}

function inferIncident(
  store: Store,
  send: Send,
  targetCard: string | undefined,
  owner: boolean,
  onlyOne = true,
) {
  const active = store.eventsOfKind(STAGING_FAILURE).flatMap(({ id }) => {
    const incident = stagingIncident(store, id);
    return incident === null ? [] : [{ id, ...incident }];
  });
  const byRequest = active.filter(({ attempt }) => named(send.text, attempt.request));
  if (byRequest.length > 0) return selectOne(byRequest);
  if (owner) {
    const scope = send.cardId?.toUpperCase();
    const namedCards = active.filter(({ card }) => named(send.text, card));
    if (namedCards.length > 0) return selectOne(namedCards);
    // A send to the owner that names no request, no card and has no --card is a plain message.
    if (!onlyOne && scope === undefined) return ok(undefined);
    return selectOne(scope === undefined ? active : active.filter(({ card }) => card === scope));
  }
  const addressed = active.filter(({ card }) => card === targetCard);
  return selectOne(addressed);
}

function selectOne(matches: readonly { id: number }[]): Result<number | undefined, string> {
  return matches.length > 1 ? err(selectIncident) : ok(matches[0]?.id);
}

function linkedIncident(store: Store, message: number | undefined): number | undefined {
  if (message === undefined) return undefined;
  const record = store.eventWhere(
    [STAGING_OWNER_REPORT, STAGING_RETRY, STAGING_DIAGNOSTIC],
    { message },
    "newest",
  );
  const incident = record?.data.incident;
  return typeof incident === "number" ? incident : undefined;
}

function selectForDelivery(
  store: Store,
  send: Send,
  owner: boolean,
  targetCard: string | undefined,
  supervised: boolean,
) {
  const selected = send.incident ?? linkedIncident(store, send.replyTo);
  if (selected !== undefined) return ok(selected);
  if (send.evidence !== undefined) return err(selectIncident);
  if (owner || targetCard !== undefined)
    return inferIncident(store, send, targetCard, owner, supervised);
  return ok(undefined);
}

/** True when the send names a card with `--card` and it is not the incident's card. */
function otherCard(send: Send, card: string): boolean {
  return send.cardId !== undefined && card !== send.cardId.toUpperCase();
}

/**
 * True when `caller` may send a staging instruction for `project`: its team lead, or the chief of
 * staff where it holds `tl:<project>` (`chiefAlone`) and no live team lead session exists.
 */
function mayInstruct(store: Store, caller: SessionRow | null, project: string): boolean {
  if (caller?.role === "tl") return caller.project === project;
  return (
    caller?.role === "em" &&
    leadHolder(store.standInAddresses(), project) === "em" &&
    !store.liveSessions().some((s) => s.role === "tl" && s.project === project)
  );
}

function checkedDelivery(
  store: Store,
  send: Send,
  id: number,
  recipient: {
    owner: boolean;
    caller: SessionRow | null;
    executor: SessionRow | null;
    targetCard: string | undefined;
    supervised: boolean;
  },
): Result<Delivery, string> {
  const incident = stagingIncident(store, id);
  if (incident === null || otherCard(send, incident.card))
    return err("staging incident is stale or belongs to another card");
  if (send.pane) return err("staging reports and retries require queued delivery without --pane");
  const observation = stagingObservation(store, send.evidence ?? 0, id, incident);
  if (send.evidence !== undefined && observation === null)
    return err("the cited evidence does not belong to this staging incident");
  const data = { card: incident.card, incident: id, evidence: send.evidence ?? null };
  const header = `Staging failure for ${incident.card} in ${incident.attempt.environment}, request ${incident.attempt.request}, step ${incident.attempt.step}.`;
  if (recipient.owner)
    return recipient.supervised
      ? ok(ownerReport(incident.attempt, data, observation))
      : keptText(send, data);
  if (
    !mayInstruct(store, recipient.caller, incident.project) ||
    recipient.targetCard !== incident.card
  )
    return err("a staging instruction must go from the project's team lead to the card's executor");
  if (send.pushKind === "local-work") return localWork(send, data);
  if (send.evidence === undefined && diagnosticText.test(send.text))
    return ok({
      card: incident.card,
      text: `${header} Diagnostic only. Inspect the failed request without running it again. Next check: ${incident.attempt.nextCheck}.`,
      event: { kind: STAGING_DIAGNOSTIC, data },
    });
  return prepareRetry(store, send, incident.project, recipient.executor, data, observation, header);
}

/** The sender's own text for the owner, with one reference line to the incident. */
function keptText(
  send: Send,
  data: { card: string; incident: number; evidence: number | null },
): Result<Delivery, string> {
  const text = send.rawText ?? send.text;
  if (text.trim() === "") return err("a send to the owner needs a text");
  const reference = `Incident ${data.incident}${data.evidence === null ? "" : `, evidence ${data.evidence}`}.`;
  const whole = text.trimEnd().endsWith(reference) ? text : `${text}\n${reference}`;
  if (whole.length > MAX_PUSH_TEXT)
    return err(
      `the text with its incident line is ${whole.length} long; the limit is ${MAX_PUSH_TEXT}`,
    );
  return ok({
    card: data.card,
    text: whole,
    kept: true,
    event: { kind: STAGING_OWNER_REPORT, data },
  });
}

function localWork(
  send: Send,
  data: { card: string; incident: number; evidence: number | null },
): Result<Delivery, string> {
  const actions: ReadonlyMap<string, string> = new Map([
    ["verify", "Run the card's local verification checks."],
    ["inspect", "Inspect the card's local source and test results."],
  ]);
  const action = actions.get(send.text.trim());
  if (action === undefined || send.evidence !== undefined)
    return err("local-work takes a structured action: verify or inspect");
  return ok({
    card: data.card,
    text: `Local work for ${data.card}. ${action} Keep the staging attempt stopped.`,
    event: { kind: "staging.local-work", data },
  });
}

export function prepareStagingDelivery(
  store: Store,
  send: Send,
  owner: boolean,
  caller: SessionRow | null,
  executor: SessionRow | null,
  address: string,
  supervised = false,
): Result<Delivery | null, string> {
  const targetCard =
    executor?.card_id ?? (address.startsWith("eng:") ? address.slice(4).toUpperCase() : undefined);
  const selected = selectForDelivery(store, send, owner, targetCard, supervised);
  if (!selected.ok) return selected;
  return selected.value === undefined
    ? ok(null)
    : checkedDelivery(store, send, selected.value, {
        owner,
        caller,
        executor,
        targetCard,
        supervised,
      });
}

export function prepareStagingAnswer(
  store: Store,
  answer: { id: number; text: string; sender: SessionRow | null; pushKind?: string | undefined },
): Result<Delivery | null, string> {
  const ask = store.getMessage(answer.id);
  if (ask?.type !== "ask") return ok(null);
  const executor = store.getSession(ask.from_addr);
  const targetCard = executor?.role === "engineer" ? executor.card_id : null;
  if (targetCard === null) return ok(null);
  const inherited = linkedIncident(store, ask.reply_to ?? undefined);
  const context =
    inherited === undefined && stageText.test(ask.text)
      ? inferIncident(store, { text: ask.text, pane: false }, targetCard, false)
      : ok(inherited);
  if (!context.ok) return context;
  return prepareStagingDelivery(
    store,
    { text: answer.text, pane: false, incident: context.value, pushKind: answer.pushKind },
    false,
    answer.sender,
    executor,
    ask.from_addr,
  );
}

function compact(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function ownerReport(
  attempt: Incident["attempt"],
  data: { card: string; incident: number; evidence: number | null },
  observation: ReturnType<typeof stagingObservation>,
): Delivery {
  const outcome = observation?.outcome;
  const report =
    outcome?.kind === "supported"
      ? `Cause: ${compact(outcome.cause, 106)}. Matching log: ${compact(observation?.logReference ?? "", 74)}.`
      : outcome?.kind === "ambiguous"
        ? `Cause unknown. Next check: ${compact(outcome.nextCheck, 90)}. Log ${compact(observation?.logReference ?? "", 32)} is inconclusive against deployed code ${compact(outcome.codeReference, 32)}.`
        : `Cause unknown. Next check: ${attempt.nextCheck}.`;
  const header = `Staging failure for ${compact(data.card, 20)} in ${compact(attempt.environment, 20)}, request ${compact(attempt.request, 30)}, step ${compact(attempt.step, 20)}. `;
  const reference = ` Incident ${data.incident}${data.evidence === null ? "" : `, evidence ${data.evidence}`}.`;
  // Reserve capacity for the direct SUMMARY tag and preserve the full-record references.
  const remaining = MAX_PUSH_TEXT - "SUMMARY:\n".length - header.length - reference.length;
  return {
    card: data.card,
    text: `${header}${compact(report, remaining)}${reference}`,
    event: { kind: STAGING_OWNER_REPORT, data },
  };
}

function prepareRetry(
  store: Store,
  send: Send,
  project: string,
  executor: SessionRow | null,
  data: { card: string; incident: number; evidence: number | null },
  observation: ReturnType<typeof stagingObservation>,
  header: string,
): Result<Delivery, string> {
  if (
    executor?.role !== "engineer" ||
    executor.verifier ||
    executor.project !== project ||
    executor.card_id !== data.card
  )
    return err("a staging retry requires the card's live executor");
  if (
    observation?.outcome.kind !== "supported" ||
    !observation.outcome.transient ||
    store.eventWhere(
      STAGING_OWNER_REPORT,
      { incident: data.incident, evidence: data.evidence ?? 0 },
      "newest",
    ) === null
  ) {
    return err("a staging retry requires matching transient evidence already cited to the owner");
  }
  const reason = StagingLine.safeParse(send.text);
  if (!reason.success)
    return err("give one short line describing what another execution will establish");
  return ok({
    card: data.card,
    text: `${header} Authorized staging retry. Check devd staging receipt with this message ID before executing. Reason: ${reason.data}`,
    event: { kind: STAGING_RETRY, data: { ...data, executor: executor.session_id } },
  });
}
