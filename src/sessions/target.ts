import { storedKey, verifierName } from "../core/ids.ts";
import type { SessionRow, Store } from "../core/store.ts";

/** The role a session shows: a verifier is an engineer row with the verifier flag. */
export function displayRole(row: Pick<SessionRow, "role" | "verifier">): string {
  return row.role === "engineer" && row.verifier === true ? "verifier" : row.role;
}

/** The role address a row owns for messages: a verifier never owns the Engineer's `eng:<card>`. */
export function addressOf(row: Pick<SessionRow, "role" | "verifier" | "name" | "card_id">): string {
  return displayRole(row) === "verifier" && row.card_id !== null
    ? verifierName(storedKey(row.card_id))
    : row.name;
}

type RequestRole = "engineer" | "verifier";

/** A request for the session of one role on one card, or for one named session id. */
export interface SessionRequest {
  readonly role: RequestRole;
  readonly card: string;
  readonly session?: string;
}

export type Resolution =
  | { readonly ok: true; readonly row: SessionRow; readonly resume: boolean }
  | { readonly ok: false; readonly refusal: string };

/**
 * The session a request goes to. A session id names its row, which must have the request's role
 * and card. Otherwise the newest live session of the role on the card gets it; with none live,
 * the newest gone one is resumed. Every row stays in the store.
 */
function resolveRequest(store: Store, req: SessionRequest): Resolution {
  if (req.session !== undefined) {
    const row = store.getSession(req.session);
    if (row === null) return { ok: false, refusal: `no session ${req.session}` };
    const role = displayRole(row);
    if (role !== req.role)
      return { ok: false, refusal: `expected role ${req.role}, actual role ${role}` };
    if (row.card_id !== req.card)
      return {
        ok: false,
        refusal: `expected card ${req.card}, actual card ${row.card_id ?? "none"}`,
      };
    return { ok: true, row, resume: row.status === "gone" };
  }
  const mine = store
    .listSessions()
    .filter((r) => r.card_id === req.card && displayRole(r) === req.role);
  const live = mine.findLast((r) => r.status !== "gone");
  if (live !== undefined) return { ok: true, row: live, resume: false };
  const gone = mine.at(-1);
  if (gone === undefined) return { ok: false, refusal: `no ${req.role} session for ${req.card}` };
  return { ok: true, row: gone, resume: true };
}

export interface RequestDeps {
  readonly store: Store;
  /** Resumes a gone session with the request text as its message. */
  readonly resume: (row: SessionRow, text: string) => Promise<void>;
  /** Puts the text in a live session's message log. */
  readonly deliver: (row: SessionRow, text: string) => Promise<void>;
}

/** Resolves a request and delivers it: a resume carries the text, a live session is told. */
export async function sendRequest(
  deps: RequestDeps,
  req: SessionRequest,
  text: string,
): Promise<Resolution> {
  const found = resolveRequest(deps.store, req);
  if (!found.ok) return found;
  if (found.resume) await deps.resume(found.row, text);
  else await deps.deliver(found.row, text);
  return found;
}

/** The addresses a row owns for messages: its role address and its session id. */
export function ownedBy(
  row: Pick<SessionRow, "role" | "verifier" | "name" | "card_id" | "session_id">,
): string[] {
  return [addressOf(row), row.session_id];
}

/** What a session holds in its tick checks: its owned addresses and, as before, its `eng:` name. */
export const heldBy = (
  row: Pick<SessionRow, "role" | "verifier" | "name" | "card_id" | "session_id">,
): string[] => [...new Set([...ownedBy(row), row.name])];
