/** The text of a down report for a role address. */
export const downLine = (address: string): string => `${address} is down`;

/** The text of a flag for a landed card that has no closeout. */
export const noCloseoutLine = (card: string, project: string): string =>
  `${card} landed with no closeout; post it with devd card comment ${card} '<text>' --closeout --project ${project}`;

/** The text of a flag for a started card with no Engineer and no landing for 6 hours. */
export const staleLine = (card: string, state: string): string =>
  `${card} has been ${state} with no Engineer and no landing for 6 h`;

/** The text of a flag for a head commit that has no stored full-stage PASS, so no deploy starts. */
export const unverifiedHeadLine = (project: string, commit: string): string =>
  `${project} is blocked: the staging deploy did not start, head commit ${commit} has no stored full-stage verify PASS`;

/** One card of a stuck milestone: its id, its state name and whether it has no Engineer. */
export type StuckLeftover = {
  readonly id: string;
  readonly state: string;
  readonly noEngineer: boolean;
};

/** The text of a flag for a current milestone with open cards but none ready or running. */
export function stuckLine(
  project: string,
  milestone: string,
  leftovers: readonly StuckLeftover[],
): string {
  const cards = leftovers
    .map((c) => `${c.id} (${c.state}${c.noEngineer ? ", no Engineer" : ""})`)
    .join(", ");
  return (
    `${project} milestone is stuck: "${milestone}" has open cards but none ready or running. ` +
    `Decide each card once: ${cards}. ` +
    `For each: start it (with a spec review first when its text changed); or move it with devd card set-milestone <id> "<later milestone>" --project ${project}; ` +
    `or close it with devd card move <id> canceled --project ${project}. ` +
    `Then run devd card comment <id> "<one-line reason>" --project ${project}. ` +
    `Do not leave a card undecided: this notice goes up again if a leftover remains after 60 minutes.`
  );
}

/** The text of a flag for a landed card with no live session and no Done mark. */
export const landedNoVerifierLine = (card: string, minutes: number): string =>
  `${card} has been landed for ${minutes} minutes with no live verifier and is not Done; ` +
  `check devd pmv status or resume the verifier`;

/** The words of a blocker kind in the zero-Engineers reason. */
const REASON_WORDS: Readonly<Record<string, string>> = { park: "parked", slots: "no free slot" };

/**
 * The text of a flag for open work that cannot proceed while no Engineer runs. It ends with the
 * reason: the kinds of the blockers, each in its own words.
 */
export function idleWorkLine(
  project: string,
  blockedLines: string,
  kinds: readonly string[] = [],
): string {
  const free = kinds.includes("slots") ? "no slot is free" : "a slot is free";
  const reasons = [...new Set(kinds.map((k) => REASON_WORDS[k] ?? k))].join(", ");
  return (
    `${project} has idle work: ${blockedLines}. ` +
    `No Engineer runs and ${free}. Clear each condition; devd lifts nothing by itself.` +
    (reasons === "" ? "" : ` Zero Engineers; reason: ${reasons}.`)
  );
}

/**
 * The reason of a failed command: the last non-empty line of its output, which is the final
 * status. Earlier lines are progress lines such as `starting machine <alias>`.
 */
export function lastLine(output: string): string {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return lines.at(-1) ?? "";
}
