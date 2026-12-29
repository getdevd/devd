/** Text that leaves the machine: a commit message, a PR body, the tracker card. */
export type ScannedText = { readonly name: string; readonly text: string };

export type PrivateReference = {
  readonly source: string;
  /** 1-based line number in the source. */
  readonly line: number;
  readonly text: string;
};

/** A session id (a UUID), a home directory or devd's own data directory. */
const LOCAL_IDS =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(^|[\s"'(])(\/home\/|\/Users\/|~\/)|\.devd\//i;
/**
 * Who or what a change came from: a tool or the reviewer after "by" or "from", a reviewer
 * request, a review round. A bare tool or reviewer word is subject matter and is no hit.
 */
const TOOLS = "claude|codex|anthropic|openai|chatgpt|gpt-\\d[\\w.-]*|copilot|gemini|grok|cursor ai";
const PROVENANCE = new RegExp(
  [
    `\\b(by|from) (the |a |an )?(${TOOLS}|reviewers?|review)\\b`,
    `\\bwith (${TOOLS})\\b`,
    `\\b(${TOOLS}|reviewers?) (asked|wanted|requested|flagged|said|suggested|wrote|found)\\b`,
    "\\baddress(es|ed)? (the )?review\\b",
    "\\bround \\d+ of \\d+\\b",
  ].join("|"),
  "i",
);
/** Trailers and marks that credit a tool. */
const ATTRIBUTION = /^\s*(co-authored-by|assisted-by|generated-by)\s*:|\bgenerated (with|by)\b|🤖/i;

/** A tracker id of one of the team keys, such as ABC-826. */
function trackerIds(teams: readonly string[]): RegExp | null {
  const keys = teams.map((t) => t.replace(/[^A-Za-z0-9]/g, "")).filter((t) => t !== "");
  return keys.length === 0 ? null : new RegExp(`\\b(${keys.join("|")})-\\d+\\b`);
}

/**
 * The first line, in source order, that names a private reference: provenance, a local
 * id (tracker id of the team, session id, local path) or an attribution trailer. Null
 * when the texts are clean.
 */
export function findPrivateReference(
  sources: readonly ScannedText[],
  opts: { readonly teams: readonly string[] },
): PrivateReference | null {
  const patterns = [PROVENANCE, LOCAL_IDS, ATTRIBUTION, trackerIds(opts.teams)];
  for (const source of sources) {
    const lines = source.text.split("\n");
    for (const [i, line] of lines.entries()) {
      if (patterns.some((p) => p?.test(line))) {
        return { source: source.name, line: i + 1, text: line.trim() };
      }
    }
  }
  return null;
}

/** A line that credits a tool or a session, which `devd ship` drops from the squash message. */
const ATTRIBUTION_LINE =
  /^\s*(co-authored-by|claude-session|assisted-by|generated-by)\s*:|generated with|🤖/iu;

/**
 * The message without its attribution lines (see `ATTRIBUTION_LINE`) and without
 * trailing blank lines. Other text is kept as it is.
 */
export function stripAttribution(message: string): string {
  return message
    .split("\n")
    .filter((line) => !ATTRIBUTION_LINE.test(line))
    .join("\n")
    .trimEnd();
}
