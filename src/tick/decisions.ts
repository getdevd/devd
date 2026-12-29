import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import {
  archiveRemoved,
  DECISIONS_PRINT_MAX_CHARS,
  decisionsFit,
  decisionsPrint,
  lockDecisions,
  logDecisionChange,
  parseDecisionLine,
  REAL_DECISION_FILES,
  readDecisions,
  replaceDecisions,
  sendDecisionChanges,
  withoutExpired,
} from "../core/decisions.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";

const DAY_MS = 24 * 3_600_000;
/** An untimed decision older than this is a review candidate. */
const STALE_MS = 14 * DAY_MS;
/** Most candidates one review message lists. */
const LIST_MAX = 15;
const TEXT_CHARS = 80;
const REVIEW_EVENT = "decisions.review";
export const REVIEW_PREFIX = "decisions review:";

/** The last line of the review message: what the EM does with it. */
const REVIEW_ACTION =
  "Ask the owner once with `devd ask owner`, listing these ids, which to remove. Then run `devd decision remove <id>` only for ids the owner names.";

/** How long the expiry waits for another writer of `decisions.md`. */
const EXPIRE_LOCK_WAIT_MS = 5_000;

/**
 * Rule, run first in every tick pass: moves each decision whose `until` has passed to the
 * archive, then removes it from `decisions.md` in one write, and sends its
 * `decision removed ... (expired)` messages. It waits up to 5 s for another writer. Returns the
 * expired ids, or why the file still holds an ended decision: the caller then runs no rule that
 * reads decisions this pass, and the next pass tries again.
 */
export async function expireDecisions(
  store: Store,
  home: string,
  clock: Clock,
): Promise<Result<string[], string>> {
  const path = join(home, "decisions.md");
  const peek = readDecisions(path);
  if (!peek.ok) return err(peek.error);
  if (withoutExpired(peek.value, clock.now()).expired.length === 0) return ok([]);
  const lock = await lockDecisions(path, clock, EXPIRE_LOCK_WAIT_MS);
  if (!lock.ok) return err(`decisions.md is locked: ${lock.error}`);
  try {
    const now = clock.now();
    const old = readDecisions(path);
    if (!old.ok) return err(old.error);
    const { text, expired } = withoutExpired(old.value, now);
    if (expired.length === 0) return ok([]);
    try {
      archiveRemoved(
        home,
        expired.map((e) => ({ line: e.line, reason: "expired" })),
        now,
      );
    } catch (e) {
      return err(`cannot write the archive, ${path} is unchanged: ${errorText(e)}`);
    }
    const failure = replaceDecisions(path, text, REAL_DECISION_FILES);
    if (failure !== null) return err(`cannot write ${path}: ${failure}`);
    for (const e of expired) logDecisionChange(home, clock, "remove", e.decision.id);
    sendDecisionChanges(
      store,
      expired.map((e) => ({
        op: "removed",
        id: e.decision.id,
        text: e.decision.text,
        reason: "expired",
        scope: e.decision.scope,
      })),
    );
    return ok(expired.map((e) => e.decision.id));
  } finally {
    lock.value.release();
  }
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The review text of a decisions file, or null when nothing needs a review. */
function reviewText(path: string, text: string, now: number): string | null {
  const stale: { readonly at: number; readonly entry: string }[] = [];
  const untagged: string[] = [];
  let count = 0;
  text.split("\n").forEach((line, i) => {
    const d = parseDecisionLine(line);
    if (d === null) {
      if (line.startsWith("- ")) {
        count++;
        untagged.push(`untagged line ${i + 1}`);
      }
      return;
    }
    count++;
    const at = Date.parse(`${d.added}T00:00:00Z`);
    if (d.until === null && now - at > STALE_MS)
      stale.push({ at, entry: `${d.id} (added ${d.added}): ${d.text.slice(0, TEXT_CHARS)}` });
  });
  const fits = decisionsFit(path, text);
  if (stale.length === 0 && untagged.length === 0 && fits) return null;
  const listed = [...stale.sort((a, b) => a.at - b.at).map((s) => s.entry), ...untagged];
  const size = decisionsPrint(path, text).length;
  return [
    `${REVIEW_PREFIX} ${count} decisions; the session-start print has ${size} characters of the ${DECISIONS_PRINT_MAX_CHARS} limit (${fits ? "fits" : "does not fit"}).`,
    `${stale.length} have no end time and are older than 14 days; ${untagged.length} lines have no tag. Oldest first:`,
    ...listed.slice(0, LIST_MAX),
    ...(listed.length > LIST_MAX ? [`and ${listed.length - LIST_MAX} more`] : []),
    REVIEW_ACTION,
  ].join("\n");
}

/**
 * Rule, once per 24 hours: when an untimed decision is older than 14 days, a line has no tag,
 * or the session-start print does not fit, sends the EM one `decisions review:` message.
 * Each run is a `decisions.review` event, so the next run waits 24 hours from it.
 * Returns the id of the message, or null.
 */
export function reviewDecisions(store: Store, home: string, now: number): number | null {
  const last = store.newestEventOfKind(REVIEW_EVENT);
  if (last !== null && now - last.at < DAY_MS) return null;
  const path = join(home, "decisions.md");
  const read = readDecisions(path);
  if (!read.ok) throw new Error(read.error);
  const text = reviewText(path, read.value, now);
  return store.atomically(() => {
    const message =
      text === null
        ? null
        : store.addDevdMessage({
            kind: "decisions-review",
            type: "message",
            from: "devd",
            to: "em",
            text,
          });
    store.appendEvent(REVIEW_EVENT, { message });
    return message;
  });
}
