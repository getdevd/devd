import { createHash } from "node:crypto";
import type { Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import { boxHolds, boxSeen, paneForTyping } from "./pane-text.ts";
import type { SessionRef, SessionRunner } from "./runner.ts";

/** The SHA-256 hex of a message: what `first_prompts` holds and the hook compares. */
export function promptSha(message: string): string {
  return createHash("sha256").update(message).digest("hex");
}

/**
 * Stores the hash of a line devd is about to type into session `name`, so the prompt hook
 * skips it as it skips a start message. Returns the earlier hash, for `setFirstPrompt` to put
 * back when the typing fails before any text reaches the terminal.
 */
export function holdTypedPrompt(store: Store, name: string, text: string): string | null {
  const previous = store.getFirstPrompt(name);
  store.setFirstPrompt(name, promptSha(text));
  return previous;
}

/**
 * After a typing call failed: puts `earlier` back only when a pane read shows the prompt box
 * without the typed text. When the text may be in the box, or the pane cannot be read, the
 * hash of the typed line stays, so a later Enter is not taken for a prompt of a person.
 */
export async function restoreHold(
  store: Store,
  runner: Pick<SessionRunner, "pane">,
  ref: SessionRef,
  name: string,
  earlier: string | null,
  text: string,
): Promise<void> {
  const pane = await runner.pane(ref, 40, { styled: true });
  if (!pane.ok) return;
  const box = paneForTyping(pane.value, ref.launchRunner ?? ref.runtime);
  if (boxSeen(box) && !boxHolds(box, text)) store.setFirstPrompt(name, earlier);
}

/**
 * Runs `call` (a runner start or resume) with the hash of its message stored for `name`
 * first, so the hook can tell devd's own message from the owner's even when it runs
 * before `call` returns. When `call` fails, the earlier row (or none) is put back.
 */
export async function withFirstPrompt<T, E>(
  store: Store,
  name: string,
  message: string,
  call: () => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  const previous = store.getFirstPrompt(name);
  store.setFirstPrompt(name, promptSha(message));
  try {
    const res = await call();
    if (!res.ok) store.setFirstPrompt(name, previous);
    return res;
  } catch (e) {
    store.setFirstPrompt(name, previous);
    throw e;
  }
}
