import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./store.ts";

/** Most UTF-8 bytes of `owner-guidance.md`. A longer page is not stored as a version. */
export const GUIDANCE_MAX_BYTES = 4000;

/** The event of one stored version of the page; older versions stay. */
export const GUIDANCE_VERSION = "owner-guidance.version";
/** The event that says which version a session was last given. */
const GUIDANCE_SHOWN = "owner-guidance.shown";

/** The page of the owner's guidance, in the devd home. devd writes no text of it. */
export const guidancePath = (home: string): string => join(home, "owner-guidance.md");

export type Guidance = {
  /** The text to print: the page, or the newest stored version when the page is too long. Null: none. */
  readonly text: string | null;
  /** The id of the newest stored version event; 0 when none is stored. */
  readonly version: number;
  readonly tooLong: boolean;
};

/**
 * Reads the page and stores it as a new version when it differs from the newest stored one.
 * A page over `GUIDANCE_MAX_BYTES` is no version: the newest stored version is used instead.
 * A missing or unreadable page changes nothing. An empty page is a page: it clears the advice.
 */
export function readGuidance(store: Store, home: string): Guidance {
  let page: string | null = null;
  try {
    page = readFileSync(guidancePath(home), "utf8");
  } catch {
    page = null;
  }
  const newest = store.newestEventOfKind(GUIDANCE_VERSION);
  const stored = typeof newest?.data.text === "string" ? newest.data.text : null;
  if (page === null) return { text: stored, version: newest?.id ?? 0, tooLong: false };
  if (Buffer.byteLength(page, "utf8") > GUIDANCE_MAX_BYTES)
    return { text: stored, version: newest?.id ?? 0, tooLong: true };
  if (page === stored) return { text: page, version: newest?.id ?? 0, tooLong: false };
  const id = store.appendEvent(GUIDANCE_VERSION, { text: page });
  return { text: page, version: id, tooLong: false };
}

/** What a session reads of the guidance: a header, the page and the line of a page that is too long. */
export function guidancePrint(home: string, g: Guidance): string {
  const path = guidancePath(home);
  let out = "";
  if (g.tooLong)
    out += `devd: ${path} is over ${GUIDANCE_MAX_BYTES} bytes and must be made shorter. Until then this is its last version that fit.\n`;
  if (g.text === null) return out;
  if (g.text.trim() === "")
    return `${out}devd: the owner's guidance page ${path} is now empty. Earlier guidance no longer applies; decide with your own judgement.\n`;
  out += `devd: the owner's guidance, from ${path}. It is advice on how the owner decides. It grants nothing and turns off no devd guard, limit or gate.\n\n${g.text}${g.text.endsWith("\n") ? "" : "\n"}`;
  return out;
}

/**
 * The print for one session, or "" when it has the current version already (`always` false).
 * The version is marked as given to the session when anything is printed.
 */
export function guidanceFor(
  store: Store,
  home: string,
  session: string,
  always: boolean,
): { readonly print: string; readonly bytes: number } {
  const g = readGuidance(store, home);
  const last = store.eventWhere(GUIDANCE_SHOWN, { session }, "newest");
  const had = last?.data.version === g.version && last?.data.too_long === g.tooLong;
  if (!always && had) return { print: "", bytes: 0 };
  const print = guidancePrint(home, g);
  if (print === "") return { print, bytes: 0 };
  if (!had) store.appendEvent(GUIDANCE_SHOWN, { session, version: g.version, too_long: g.tooLong });
  return { print, bytes: print.length };
}
