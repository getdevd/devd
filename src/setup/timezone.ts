/** Names a machine uses for "no time zone set": its system zone is UTC. */
const UTC_NAMES: ReadonlySet<string> = new Set([
  "UTC",
  "Etc/UTC",
  "Etc/UCT",
  "UCT",
  "Etc/GMT",
  "GMT",
  "Etc/Universal",
  "Universal",
  "Etc/Zulu",
  "Zulu",
  "",
]);

/** True when the system zone is one of the UTC names (or empty). */
export function isUtcName(zone: string): boolean {
  return UTC_NAMES.has(zone);
}

/** True when `Intl` accepts the zone name. */
export function isValidZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const NO_LOOKUP_TEXT =
  "no system time zone. A lookup sends this machine's IP address to the third-party service ipapi.co. Tell the owner, and run devd timezone propose --lookup only after the owner agrees. Else ask the owner for their city.\n";

export const NO_PROPOSAL_TEXT = "no proposal: ask the owner for their city.\n";

export const systemProposal = (zone: string): string =>
  `proposal: ${zone} (from this machine's system time zone)\n`;

export const lookupProposal = (zone: string, city: string): string =>
  `proposal: ${zone} (This machine looks like it's in ${city}. Is that your time zone too?)\n`;
