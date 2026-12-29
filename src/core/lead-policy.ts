import { z } from "zod";
import {
  type Config,
  EngineerRuntime,
  type ReviewerSlot,
  type ReviewKind,
  registryRefOf,
} from "./config.ts";
import { err, ok, type Result } from "./result.ts";
import type { Store } from "./store.ts";

const Launch = z.strictObject({
  runner: EngineerRuntime,
  provider: z.string(),
  model: z.string(),
});
const ReviewList = z.array(Launch).min(1);
const Snapshot = z.strictObject({
  engineer: Launch,
  verifier: Launch,
  reviewers: z.strictObject({
    default: ReviewList,
    spec: ReviewList.optional(),
    code: ReviewList.optional(),
    pmv: ReviewList.optional(),
    decision: ReviewList.optional(),
  }),
});

export function savedLeadPolicy(
  store: Pick<Store, "leadPolicySnapshot">,
  lane: string,
  card: string,
) {
  const row = store.leadPolicySnapshot(lane, card);
  return row?.policy == null ? null : Snapshot.parse(JSON.parse(row.policy));
}

export function issueLeadPolicy(config: Config, store: Store, lane: string, card: string) {
  const policy = config.projects?.[lane]?.lead_policy;
  const choice = (alias: string) => {
    const ref = registryRefOf(config, alias);
    if (ref === undefined) throw new Error(`invalid lead policy model alias: ${alias}`);
    return { runner: ref.runner ?? "claude", provider: ref.provider, model: ref.model };
  };
  const snapshot =
    policy == null
      ? null
      : JSON.stringify({
          engineer: choice(policy.engineer),
          verifier: choice(policy.verifier),
          reviewers: Object.fromEntries(
            Object.entries(policy.reviewers).map(([kind, aliases]) => [kind, aliases?.map(choice)]),
          ),
        });
  const captured = store.captureLeadPolicy(lane, card, snapshot);
  return captured === null ? null : Snapshot.parse(JSON.parse(captured));
}

export function leadReviewers(
  config: Config,
  store: Store,
  lane: string | undefined,
  card: string | undefined,
  kind: ReviewKind,
): readonly ReviewerSlot[] | undefined {
  if (lane === undefined || card === undefined) return undefined;
  const policy = issueLeadPolicy(config, store, lane, card);
  return (policy?.reviewers[kind] ?? policy?.reviewers.default)?.map(({ runner, model }) => ({
    tool: runner,
    model,
  }));
}

export function policyGoverns(config: Config, store: Store, lane: string, card: string): boolean {
  const saved = store.leadPolicySnapshot(lane, card);
  return saved === null ? config.projects?.[lane]?.lead_policy != null : saved.policy !== null;
}

export function anyLeadPolicy(config: Config, store: Store, card: string): boolean {
  // A confirmed issue lane decides whether review needs policy authority. Other
  // lanes matter only while ownership is still unknown, when we must fail closed.
  const lane = knownReviewLane(config, store, card);
  if (lane !== undefined) return policyGoverns(config, store, lane, card);
  return Object.keys(config.projects ?? {}).some((lane) =>
    policyGoverns(config, store, lane, card),
  );
}

type ReviewScope = {
  requested?: string | null | undefined;
  sessionLane?: string | null | undefined;
  boundCard?: string | null | undefined;
  owner: boolean;
};

function reviewScopeRefusal(scope: ReviewScope, lane: string, card: string): string | null {
  if (scope.boundCard != null && scope.boundCard !== card)
    return "review settings are only available for the caller's card";
  if (
    (scope.requested != null && scope.requested !== lane) ||
    (scope.sessionLane != null && scope.sessionLane !== lane)
  )
    return "review settings are only available for the issue's lead";
  return null;
}

function uniqueLane(config: Config): string | undefined {
  const lanes = Object.keys(config.projects ?? {});
  return lanes.length === 1 ? lanes[0] : undefined;
}

/** Lane already established by launch admission or a coordinator-confirmed review. */
export function knownReviewLane(config: Config, store: Store, card: string): string | undefined {
  return (
    store.newestEngineerSession(card, true)?.project ??
    Object.keys(config.projects ?? {}).find((lane) => store.leadPolicySnapshot(lane, card) !== null)
  );
}

/** Resolve review settings only after identifying the issue's actual dispatch lane. */
export function reviewLeadLane(
  config: Config,
  store: Store,
  card: string,
  scope: ReviewScope,
  confirmedLane?: string,
): Result<string | undefined, string> {
  const known = knownReviewLane(config, store, card) ?? confirmedLane;
  if (known === undefined && anyLeadPolicy(config, store, card))
    return err("confirm the issue's tech lead on the coordinator before running its review");
  const candidate =
    known ?? scope.sessionLane ?? (scope.owner ? scope.requested : undefined) ?? uniqueLane(config);
  if (candidate === undefined)
    return anyLeadPolicy(config, store, card)
      ? err("specify the issue's tech lead with --project before running its review")
      : ok(undefined);
  const governs = (lane: string) => policyGoverns(config, store, lane, card);
  if (!governs(candidate) && (scope.requested == null || !governs(scope.requested)))
    return ok(candidate);
  const refused = reviewScopeRefusal(scope, candidate, card);
  return refused === null ? ok(candidate) : err(refused);
}
