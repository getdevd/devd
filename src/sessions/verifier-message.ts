import { type CriterionRecord, renderRecord } from "../core/card-criteria.ts";
import { verifierCriteria } from "../pmv/report.ts";
import { REHEARSAL_PROMPT, VERIFIER_PROMPT } from "./roles.ts";

/** The role text of a rehearsal session, for the first message that `spawnSession` builds. */
export { REHEARSAL_PROMPT };

/** One landed commit of a card: the repo it is in, or null for a card of one repo. */
export type LandedCommit = { readonly repo: string | null; readonly commit: string };

/** What a verifier's first message states about the landing it checks. */
export type VerifierFacts = {
  readonly card: string;
  /** The stored criteria of the card. */
  readonly records: readonly CriterionRecord[];
  readonly landed: readonly LandedCommit[];
  /** Round, environment and other lines the caller adds, as the tick gives them. */
  readonly extra?: string | undefined;
  /** The approved design section, as `renderDesign` builds it; absent when none is read. */
  readonly design?: string | undefined;
};

/**
 * The first message of a verifier session: the verifier role text, the landed commit of each
 * repo, each criterion that is the verifier's with its number and proof path, and the report
 * command. It holds no builder text.
 */
export function verifierMessage(facts: VerifierFacts): string {
  const mine = new Set(verifierCriteria(facts.records));
  const criteria = facts.records
    .filter((c) => mine.has(c.n))
    .map(
      (c) => `${c.n}. ${renderRecord(c)}${c.output === null ? "" : `\n   Proof path: ${c.output}`}`,
    );
  const landed =
    facts.landed.length === 0
      ? ["Landed commit: unknown; read it with git log in the worktree."]
      : facts.landed.map((l) =>
          l.repo === null
            ? `Landed commit: ${l.commit}`
            : `Landed commit of repo ${l.repo}: ${l.commit}`,
        );
  return [
    VERIFIER_PROMPT.trimEnd(),
    "",
    `Verify the landed card ${facts.card}.`,
    ...landed,
    ...(facts.extra === undefined ? [] : [facts.extra]),
    "",
    ...(facts.design === undefined ? [] : ["Approved design:", facts.design, ""]),
    "Your criteria:",
    ...criteria,
    "",
    `Report with: devd pmv report --card ${facts.card} --file <verdict file>`,
  ].join("\n");
}
