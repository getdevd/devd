import type { ExitReason } from "../core/store.ts";
import { paneState, usageLimited } from "./pane-text.ts";

/**
 * `not-read`: the scan made no read of the session this pass (its machine's devd is too old
 * to answer one), so it says nothing of the session's state.
 */
export const ATTENTION_ORDER: readonly [
  "unreachable",
  "not-read",
  "gone",
  "blocked",
  "usage-limit",
  "waiting-input",
  "unread",
  "quiet",
  "ok",
] = [
  "unreachable",
  "not-read",
  "gone",
  "blocked",
  "usage-limit",
  "waiting-input",
  "unread",
  "quiet",
  "ok",
];
export type Attention = (typeof ATTENTION_ORDER)[number];

export type Read<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

/** What one scan learned about one session. A null read was not made. */
export type ScanFacts = {
  readonly store_status: "running" | "waiting-in-hook" | "gone";
  readonly exit_reason: ExitReason | null;
  readonly status: Read<"running" | "stopped"> | null;
  readonly activity: Read<{
    readonly quiet_s: number;
    readonly tool_running: boolean | null;
  }> | null;
  readonly idle: Read<number | null> | null;
  readonly pane:
    | { readonly ok: true; readonly text: string }
    | { readonly ok: false; readonly error: string; readonly gone: boolean }
    | null;
  readonly unread_count: number;
};

const QUIET_AFTER_S = 300;
const USAGE_LIMIT_QUIET_S = 60;

type Result = { readonly attention: Attention; readonly error: string | null };
const word = (attention: Attention, error: string | null = null): Result => ({ attention, error });

/** The first read that decides the attention of a live row, or null when none does. */
function failedRead(f: ScanFacts): Result | null {
  if (f.status?.ok === false) return word("unreachable", f.status.error);
  if (f.status?.ok === true && f.status.value === "stopped") return word("gone");
  if (f.activity?.ok === false) return word("unreachable", f.activity.error);
  if (f.idle?.ok === false) return word("unreachable", f.idle.error);
  if (f.pane?.ok === false) {
    return f.pane.gone ? word("gone") : word("unreachable", f.pane.error);
  }
  return null;
}

function isQuiet(f: ScanFacts): boolean {
  if (f.idle?.ok !== true || f.idle.value === null || !(f.idle.value >= QUIET_AFTER_S))
    return false;
  return f.activity?.ok === true && f.activity.value.tool_running !== true;
}

/** Whether the pane shows the usage-limit message and the session has made no progress. */
function atUsageLimit(f: ScanFacts, patterns: readonly string[]): boolean {
  if (f.pane?.ok !== true || f.activity?.ok !== true) return false;
  const { quiet_s, tool_running } = f.activity.value;
  if (quiet_s < USAGE_LIMIT_QUIET_S || tool_running === true) return false;
  return usageLimited(f.pane.text, patterns);
}

/** The one attention word for a session, from the facts of one scan. */
export function attentionOf(f: ScanFacts, usagePatterns: readonly string[]): Result {
  if (f.store_status === "gone") return word(f.exit_reason === "blocked" ? "blocked" : "gone");
  const failed = failedRead(f);
  if (failed) return failed;
  if (atUsageLimit(f, usagePatterns)) return word("usage-limit");
  if (f.pane?.ok === true && paneState(f.pane.text) === "dialog") return word("waiting-input");
  if (f.unread_count > 0) return word("unread");
  return word(isQuiet(f) ? "quiet" : "ok");
}
