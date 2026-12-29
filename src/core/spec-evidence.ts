import { createHash } from "node:crypto";
import type { Config, SpecEvidenceTarget } from "./config.ts";
import type { Store } from "./store.ts";

/** Match a tracker project by its configured id or name without picking between aliases. */
export function matchingTrackerProjects(
  config: Pick<Config, "projects">,
  connection: string,
  found: { readonly id: string | null; readonly name: string | null } | null,
): string[] {
  if (found === null) return [];
  return Object.entries(config.projects ?? {}).flatMap(([name, project]) => {
    const target = project.tracker_project ?? name;
    return project.connection === connection && (target === found.id || target === found.name)
      ? [name]
      : [];
  });
}

export function evidenceMembershipRefusal(
  config: Pick<Config, "projects">,
  card: string,
  project: string,
  connection: string,
  actual: { readonly id: string | null; readonly name: string | null } | null,
): string | null {
  const matches = matchingTrackerProjects(config, connection, actual);
  if (matches.length > 1)
    return `the tracker project for ${card} matches multiple configured projects`;
  return matches[0] === project
    ? null
    : `${card} is not in the tracker project configured for ${project}`;
}

/** A card can move into an evidence-backed project on the same tracker connection. */
export function requiresEvidenceMembership(
  config: Pick<Config, "projects">,
  project: string | null,
): boolean {
  if (project === null) return false;
  const connection = config.projects?.[project]?.connection;
  return connection !== undefined && connectionUsesEvidence(config, connection);
}

function connectionUsesEvidence(config: Pick<Config, "projects">, connection: string): boolean {
  return Object.values(config.projects ?? {}).some(
    (other) => other.connection === connection && other.spec?.evidence !== undefined,
  );
}

/** A saved tracker association still matters if the former project is now connectionless. */
export function requiresCardEvidenceMembership(
  config: Pick<Config, "projects">,
  store: Pick<Store, "trackerCardRow" | "latestCardText">,
  project: string | null,
  card: string,
): boolean {
  if (requiresEvidenceMembership(config, project)) return true;
  if (
    !Object.values(config.projects ?? {}).some(
      (other) => other.connection !== undefined && other.spec?.evidence !== undefined,
    )
  )
    return false;
  const associations = [
    store.trackerCardRow(card)?.connection,
    store.latestCardText(card)?.connection,
  ];
  return associations.some(
    (connection) => connection !== undefined && connectionUsesEvidence(config, connection),
  );
}

export function projectEvidence(config: Pick<Config, "projects">, project: string | null) {
  const projects = config.projects ?? {};
  return project !== null && Object.hasOwn(projects, project)
    ? projects[project]?.spec?.evidence
    : undefined;
}

/** Identifies the configured account and endpoint without reading the credential. */
export function evidenceBinding(target: SpecEvidenceTarget): string {
  return createHash("sha256")
    .update(JSON.stringify([target.origin, target.credential_file, target.access_identity]))
    .digest("hex");
}

/** Undefined leaves the caller's existing legacy approval rule in place. */
export function evidenceApproval(
  store: Store,
  config: Pick<Config, "projects">,
  card: string,
  project: string | null,
  text: string | undefined = store.latestCardText(card)?.description,
): boolean | undefined {
  const attempt = store.latestSpecEvidenceAttempt(card);
  const targets = projectEvidence(config, project);
  if (attempt === null) return targets === undefined ? undefined : false;
  const review = store.specReviewsForCard(card).at(-1);
  if (targets === undefined)
    return review !== undefined && store.isEvidenceSpecRound(card, review.round)
      ? false
      : undefined;
  if (attempt.project !== project || !Object.hasOwn(targets, attempt.environment)) return false;
  const target = targets[attempt.environment];
  return (
    target !== undefined &&
    attempt.binding === evidenceBinding(target) &&
    text !== undefined &&
    attempt.draft_sha256 === createHash("sha256").update(text).digest("hex") &&
    review?.verdict === "PASS" &&
    attempt.review_round === review.round
  );
}
