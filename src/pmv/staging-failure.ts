import { z } from "zod";
import type { Store } from "../core/store.ts";

export const StagingIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/);
export const StagingLine = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine((value) =>
    Array.from(value).every(
      (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
    ),
  );
const Revision = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const Attempt = z.strictObject({
  environment: StagingIdentifier,
  request: StagingIdentifier,
  step: StagingIdentifier,
  revision: Revision,
});

export const FailedAttempt = Attempt.extend({ nextCheck: StagingLine });
export const StagingObservation = z.strictObject({
  attempt: Attempt,
  logReference: StagingIdentifier,
  outcome: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("supported"), cause: StagingLine, transient: z.boolean() }),
    z.strictObject({
      kind: z.literal("ambiguous"),
      nextCheck: StagingLine,
      codeReference: StagingIdentifier,
    }),
  ]),
});

type Attempt = z.infer<typeof Attempt>;
export type FailedAttempt = z.infer<typeof FailedAttempt>;
export type StagingObservation = z.infer<typeof StagingObservation>;

export function sameAttempt(actual: Attempt, expected: Attempt): boolean {
  return (
    actual.environment === expected.environment &&
    actual.request === expected.request &&
    actual.step === expected.step &&
    actual.revision === expected.revision
  );
}

export const STAGING_FAILURE = "staging.failure";
export const STAGING_OBSERVATION = "staging.observation";
export const STAGING_OWNER_REPORT = "staging.owner-report";
export const STAGING_RETRY = "staging.retry";

const Incident = z.object({
  card: StagingIdentifier,
  project: StagingIdentifier,
  landing: z.number().int().positive(),
  attempt: FailedAttempt,
});
export type Incident = z.infer<typeof Incident>;

export function stagingIncident(store: Store, id: number): Incident | null {
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = store.eventsOfKind({ after: id - 1 }, STAGING_FAILURE)[0];
  if (row?.id !== id) return null;
  const parsed = Incident.safeParse(row.data);
  if (!parsed.success) return null;
  const incident = parsed.data;
  const landing = store.newestLanding(incident.card);
  if (landing?.seq !== incident.landing) return null;
  return judged(store, incident.card, landing.commit, row.at) ? null : incident;
}

/**
 * True when the incident's card ended: it is Done or Canceled in the stored tracker state, or
 * its landing commit has a PASS or FAIL verdict written after the incident. A CANNOT_JUDGE
 * verdict does not end it. The state is read; no event is written.
 */
function judged(store: Store, card: string, commit: string | null, since: number): boolean {
  const stage = store.cardStage(card);
  if (stage === "done" || stage === "canceled") return true;
  const verdict = commit === null ? null : store.getPmvVerdict(card, commit);
  return verdict !== null && verdict.verdict !== "CANNOT_JUDGE" && verdict.at > since;
}

export function stagingObservation(
  store: Store,
  id: number,
  incidentId: number,
  incident: Incident,
): StagingObservation | null {
  if (id <= 0) return null;
  const row = store
    .cardEventsOfKind(incident.card, STAGING_OBSERVATION)
    .find((event) => event.id === id && event.data.incident === incidentId);
  const parsed = StagingObservation.safeParse(row?.data.observation);
  return parsed.success && sameAttempt(parsed.data.attempt, incident.attempt) ? parsed.data : null;
}
