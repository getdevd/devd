import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentCallScope } from "../core/call-scope.ts";
import { devdHome, loadConfig } from "../core/config.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { pushPointer, wakePointer } from "../messages/pointer.ts";
import { holdTypedPrompt, promptSha, restoreHold } from "../sessions/first-prompt.ts";
import { POINTER_PUSHED, type StagedPointerRetry } from "../sessions/lifecycle.ts";
import { leftForLimit } from "../sessions/limit-quiet.ts";
import {
  boxDraft,
  boxHolds,
  boxSeen,
  boxText,
  paneBusy,
  paneForTyping,
  paneHoldsDraft,
  promptInput,
} from "../sessions/pane-text.ts";
import { refOf } from "../sessions/ref.ts";
import { describeSessionError, type SessionRef, type SessionRunner } from "../sessions/runner.ts";
import { HQ } from "../sessions/spawn.ts";
import type { CliDeps } from "./deps.ts";

/** Lines of the terminal that `--pane` reads to find an empty prompt. */
const PANE_LINES = 40;
/** Typed text must be shorter than this many characters. */
const TYPED_MAX = 400;
/** The longest wait for the pane to show the typed text before Enter, in ms. */
const ENTER_WAIT_MS = 1000;
/** The gap between two pane reads while `--pane` waits, in ms. */
const POLL_MS = 100;
/** The longest wait, in ms, for the text to leave the box after Enter. */
const CONFIRM_TOTAL_MS = 3000;
const CONFIRM_READS = CONFIRM_TOTAL_MS / POLL_MS;

export { pushPointer, wakePointer };

/** A step of `--pane` typing that failed after the first key went in. */
export type TypingStep = "text" | "record" | "wait" | "enter" | "submit" | "confirm" | "changed";

const typingFailure = (step: TypingStep, detail: string) => ({ failed: { step, detail } });

type Failed = { readonly failed: { step: TypingStep; detail: string } };

function typingPane(ref: SessionRef, pane: string): string {
  return paneForTyping(pane, ref.launchRunner ?? ref.runtime);
}

/** The ms of a wait of `total` ms that are left, never below 0. */
const timeLeft = (deps: CliDeps, start: number, total: number): number =>
  Math.max(0, total - (deps.clock.now() - start));

/** The sleep before a confirm read: "over" when the 3 s are spent, a failure when the clock fails. */
async function confirmSleep(
  deps: CliDeps,
  start: number,
  n: number,
): Promise<Failed | "over" | null> {
  const left = timeLeft(deps, start, CONFIRM_TOTAL_MS);
  if (n > 0 && left <= 0) return "over";
  try {
    await deps.clock.sleep(Math.min(POLL_MS, left));
    return null;
  } catch (e) {
    return typingFailure("confirm", e instanceof Error ? e.message : String(e));
  }
}

/**
 * Reads the pane up to `CONFIRM_READS` times. "left" at the first read that shows the box
 * without the text; "held" when every read held it; "unknown" when no read showed departure
 * and one did not show the box; a failure when a read fails.
 */
async function confirmRound(
  deps: CliDeps,
  runner: SessionRunner,
  ref: SessionRef,
  text: string,
): Promise<"left" | "held" | "unknown" | Failed> {
  let unknown = false;
  const start = deps.clock.now();
  for (let n = 0; n < CONFIRM_READS; n++) {
    const waited = await confirmSleep(deps, start, n);
    if (waited === "over") break;
    if (waited !== null) return waited;
    const pane = await runner.pane(ref, PANE_LINES, { styled: true });
    if (!pane.ok) return typingFailure("confirm", describeSessionError(pane.error));
    const prompt = typingPane(ref, pane.value);
    if (!boxSeen(prompt)) unknown = true;
    else if (!boxHolds(prompt, text)) return "left";
  }
  return unknown ? "unknown" : "held";
}

/**
 * Reads the pane every `POLL_MS` until two reads in a row show the box with exactly the typed
 * text and no running turn, or `ENTER_WAIT_MS` pass. A failed read counts as not ready. The
 * check before Enter makes the decision either way.
 */
async function waitForTyped(
  deps: CliDeps,
  runner: SessionRunner,
  ref: SessionRef,
  text: string,
): Promise<void> {
  let ready = 0;
  const start = deps.clock.now();
  for (let n = 0; n <= ENTER_WAIT_MS / POLL_MS; n++) {
    if (n > 0) {
      const left = timeLeft(deps, start, ENTER_WAIT_MS);
      if (left <= 0) return;
      await deps.clock.sleep(Math.min(POLL_MS, left));
    }
    const pane = await runner.pane(ref, PANE_LINES, { styled: true });
    if (currentCallScope()?.signal.aborted === true) return;
    const prompt = pane.ok ? typingPane(ref, pane.value) : null;
    ready =
      prompt !== null && !paneBusy(prompt) && boxText(prompt) === collapse(text) ? ready + 1 : 0;
    if (ready >= 2) return;
  }
}

/** Whitespace runs to one space, trimmed: how the box text and the typed text are compared. */
const collapse = (t: string): string => t.replace(/\s+/g, " ").trim();

/**
 * A fresh read right before an Enter. Null when the box holds exactly the typed text and no
 * turn runs; otherwise the failure, and no key goes in.
 */
async function checkBeforeEnter(
  runner: SessionRunner,
  ref: SessionRef,
  text: string,
): Promise<Failed | null> {
  const pane = await runner.pane(ref, PANE_LINES, { styled: true });
  if (currentCallScope()?.signal.aborted === true)
    return typingFailure("enter", "notification cancelled");
  if (!pane.ok) return typingFailure("confirm", describeSessionError(pane.error));
  const prompt = typingPane(ref, pane.value);
  if (paneBusy(prompt)) return typingFailure("changed", "the session became busy before Enter");
  if (boxText(prompt) !== collapse(text))
    return typingFailure("changed", "the prompt changed before Enter");
  return null;
}

/**
 * After a failure before any Enter: removes the typed pointer, and only that. Two Escape
 * presses clear the input of the session; they go in only when a fresh read shows an idle
 * session whose box holds exactly the pointer. Nothing is acked here. The cleanup is best-effort:
 * the failure it follows is the one reported.
 */
async function clearTyped(runner: SessionRunner, ref: SessionRef, text: string): Promise<void> {
  if ((ref.launchRunner ?? ref.runtime) === "codex") return;
  const pane = await runner.pane(ref, PANE_LINES, { styled: true });
  if (!pane.ok || paneBusy(pane.value)) return;
  if (!boxSeen(pane.value) || boxText(pane.value) !== collapse(text)) return;
  for (let n = 0; n < 2; n++) {
    const sent = await runner.sendKeys(ref, "Escape");
    if (!sent.ok) return;
  }
}

/** Presses Enter, up to twice, until a confirm round shows the text left the prompt. */
async function enterUntilGone(
  deps: CliDeps,
  runner: SessionRunner,
  ref: SessionRef,
  text: string,
  onSubmitted?: () => void,
  retryHeld = onSubmitted === undefined,
  onUncertain?: () => void,
  clearOnFailure = true,
): Promise<Failed | null> {
  for (let press = 1; press <= 2; press++) {
    const unchanged = await prepareEnter(runner, ref, text, clearOnFailure && press === 1);
    if (unchanged !== null) return unchanged;
    const failed = await sendEnter(deps, runner, ref, onSubmitted);
    if (failed !== null) return failed;
    const round = await confirmRound(deps, runner, ref, text);
    if (round === "left") return null;
    if (typeof round === "object") {
      onUncertain?.();
      return round;
    }
    if (round === "unknown") {
      onUncertain?.();
      return typingFailure("confirm", "the prompt box is not in the capture");
    }
    if (!retryHeld) return typingFailure("submit", "automatic pointer submission is not confirmed");
  }
  return typingFailure("submit", "the prompt still holds the text after two Enter presses");
}

async function prepareEnter(
  runner: SessionRunner,
  ref: SessionRef,
  text: string,
  clearOnFailure: boolean,
): Promise<Failed | null> {
  const unchanged = await checkBeforeEnter(runner, ref, text);
  if (unchanged !== null && clearOnFailure && currentCallScope()?.signal.aborted !== true)
    await clearTyped(runner, ref, text);
  return unchanged;
}

/** Reserve an uncertain in-flight Enter before a timeout can release the store. */
async function sendEnter(
  deps: CliDeps,
  runner: SessionRunner,
  ref: SessionRef,
  onSubmitted?: () => void,
): Promise<Failed | null> {
  const signal = currentCallScope()?.signal;
  const aborted = () => signal?.aborted === true;
  if (aborted()) return typingFailure("enter", "notification cancelled");
  const onAbort = () => {
    try {
      onSubmitted?.();
    } catch (e) {
      deps.err(
        `devd: warning: could not record uncertain pointer: ${e instanceof Error ? e.message : String(e)}\n`,
      );
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const entered = await runner.sendKeys(ref, "Enter");
    if (aborted()) return typingFailure("enter", "notification cancelled");
    if (!entered.ok) return typingFailure("enter", describeSessionError(entered.error));
    onSubmitted?.();
    return null;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** A refusal; `capture` is the file that holds the pane capture the refusal judged. */
export type Refused = { readonly refused: string; readonly capture?: string | undefined };

/** Stores the capture in the devd data directory, one file per refusal. Null when it cannot. */
function storeCapture(deps: CliDeps, pane: string): string | undefined {
  const dir = join(devdHome(deps.env), "pane-captures");
  const path = join(dir, `${deps.clock.now()}-${crypto.randomUUID()}.txt`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, pane, { flag: "wx" });
    return path;
  } catch {
    return undefined;
  }
}

/** The refusal text for a warning: the reason, and the capture file when one was stored. */
export const refusalText = (r: Refused): string =>
  r.capture === undefined ? r.refused : `${r.refused} (pane capture: ${r.capture})`;

/**
 * Types the pointer under the caller's sessions lock; records confirmed or uncertain submission.
 * The original message stays unread until its consumer acknowledges it.
 */
async function typeAndSend(
  deps: CliDeps,
  store: Store,
  runner: SessionRunner,
  ref: SessionRef,
  ids: readonly number[],
  text: string,
  onSubmitted?: () => void,
  holdFor?: string,
): Promise<Failed | null> {
  // The hook of the session skips this line as devd's own, not as a prompt of a person. The
  // hash stays while the text may be in the box: a retry of Enter finds it in place.
  const earlier = holdFor === undefined ? null : holdTypedPrompt(store, holdFor, text);
  const typed = await runner.sendKeys(ref, { text });
  if (!typed.ok) {
    if (holdFor !== undefined) await restoreHold(store, runner, ref, holdFor, earlier, text);
    return typingFailure("text", describeSessionError(typed.error));
  }
  try {
    await waitForTyped(deps, runner, ref, text);
  } catch (e) {
    if (currentCallScope()?.signal.aborted !== true) await clearTyped(runner, ref, text);
    return typingFailure("wait", e instanceof Error ? e.message : String(e));
  }
  if (ids.length === 0) return await enterUntilGone(deps, runner, ref, text, onSubmitted);
  let submitted = false;
  const markSubmitted = () => {
    if (submitted) return;
    for (const id of ids) store.appendEvent(POINTER_PUSHED, { message: id });
    submitted = true;
  };
  try {
    const result = await enterUntilGone(
      deps,
      runner,
      ref,
      text,
      () => {
        if (currentCallScope()?.signal.aborted === true) markSubmitted();
      },
      true,
      markSubmitted,
    );
    if (result === null) markSubmitted();
    return result;
  } catch (e) {
    return typingFailure("record", e instanceof Error ? e.message : String(e));
  }
}

/** A busy pane that holds typed text is a draft refusal; the draft is never touched. */
const busyReason = (pane: string): string =>
  paneHoldsDraft(pane) ? "prompt holds a draft (session is busy)" : "session is busy";

/** Why no empty prompt shows: typed text under a spinner is still a draft. */
const noPromptReason = (pane: string): string =>
  paneHoldsDraft(pane) ? "prompt holds a draft (spinner shown)" : "pane shows no empty prompt";

/** Presses Enter on a pointer typed in an earlier pass, when the box still holds exactly it. */
async function retryStaged(
  deps: CliDeps,
  store: Store,
  runner: SessionRunner,
  row: SessionRow,
  ids: readonly number[],
  prompt: string,
  retry: StagedPointerRetry | undefined,
  refuse: (why: string) => Refused,
): Promise<Refused | Failed | null> {
  if (retry === undefined || ids.length !== 0 || boxText(prompt) !== collapse(retry.text))
    return refuse("prompt holds a draft");
  const current = store.getSession(row.session_id);
  if (current === null || current.status === "gone" || current.stopping_since !== null)
    return refuse("session is stopping or gone");
  // The hash row must be in place for the hook to skip this line when Enter reaches it.
  if (row.machine === HQ) store.setFirstPrompt(row.name, promptSha(retry.text));
  return await enterUntilGone(
    deps,
    runner,
    refOf(row),
    retry.text,
    retry.onSubmitted,
    false,
    undefined,
    false,
  );
}

/** The checks and the typing of `typeInto` for a row already found; records confirmed or uncertain pointers for `ids`; messages remain unread. */
export async function typeIntoRow(
  deps: CliDeps,
  store: Store,
  runner: SessionRunner,
  row: SessionRow,
  _to: readonly string[],
  ids: readonly number[],
  text: string,
  onSubmitted?: () => void,
  retryStagedPointer?: StagedPointerRetry,
): Promise<Refused | { readonly failed: { step: TypingStep; detail: string } } | null> {
  // Only a short pointer is typed: a long or multi-line text fails the terminal's command limit.
  if (text.length >= TYPED_MAX || /[\r\n]/.test(text))
    return { refused: "text is not a short pointer" };
  // A session that waits for its provider's limit to reset gets no typed line.
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  if (leftForLimit({ store, clock: deps.clock, config: loaded.ok ? loaded.value : undefined }, row))
    return { refused: "the session waits for its provider's usage limit to reset" };
  const ref = refOf(row);
  const pane = await runner.pane(ref, PANE_LINES, { styled: true });
  if (!pane.ok) return { refused: `pane: ${describeSessionError(pane.error)}` };
  const refuse = (why: string): Refused => ({
    refused: why,
    capture: storeCapture(deps, pane.value),
  });
  const prompt = typingPane(ref, pane.value);
  if (paneBusy(prompt)) return refuse(busyReason(prompt));
  // A dim suggestion is not text. Real text is a draft: it is never cleared or typed after.
  const input = promptInput(prompt);
  if (input.kind === "none") return refuse(noPromptReason(prompt));
  if (input.kind === "typed")
    return await retryStaged(deps, store, runner, row, ids, prompt, retryStagedPointer, refuse);
  // The live prompt describes the foreground turn. Child processes may be background
  // jobs that outlive it; their presence cannot veto an otherwise accepting prompt.
  if (ids.length === 0) {
    const reason = await recheckAutomatic(deps, store, runner, row);
    if (reason !== null) return reason;
  }
  return await typeAndSend(
    deps,
    store,
    runner,
    ref,
    ids,
    text,
    onSubmitted,
    row.machine === HQ ? row.name : undefined,
  );
}

/** Recheck automatic delivery while tick holds the sessions lock. */
async function recheckAutomatic(
  deps: CliDeps,
  store: Store,
  runner: SessionRunner,
  row: SessionRow,
): Promise<Refused | null> {
  const ref = refOf(row);
  const pane = await runner.pane(ref, PANE_LINES, { styled: true });
  if (!pane.ok) return { refused: `pane: ${describeSessionError(pane.error)}` };
  const refuse = (why: string): Refused => ({
    refused: why,
    capture: storeCapture(deps, pane.value),
  });
  const prompt = typingPane(ref, pane.value);
  if (paneBusy(prompt)) return refuse(busyReason(prompt));
  const input = promptInput(prompt);
  if (input.kind === "none") return refuse(noPromptReason(prompt));
  if (input.kind === "typed") return refuse("prompt holds a draft");
  const current = store.getSession(row.session_id);
  if (current === null || current.status === "gone" || current.stopping_since !== null)
    return refuse("session is stopping or gone");
  if (currentCallScope()?.signal.aborted === true) return refuse("notification cancelled");
  return null;
}

/** How many times, and how far apart in ms, `clearInputOfRow` reads the pane to see the draft go. */
const CLEAR_READS = 3;
const CLEAR_DELAY_MS = 200;

/** What `clearInputOfRow` did: the draft length it removed, or why it did not. */
export type ClearResult =
  | { readonly cleared: number }
  | { readonly empty: true }
  | { readonly refused: string }
  | { readonly failed: string };

/**
 * Clears the draft in an idle input box. Keys go in only when the pane shows the box with a
 * rule above and below the mark line and no spinner, footer or dialog. A box with no text, or
 * only a dim suggestion, is already empty. Two Escape presses clear the input; the pane is
 * then read up to `CLEAR_READS` times to see the box empty. Never returns the draft text.
 */
export async function clearInputOfRow(
  deps: CliDeps,
  runner: SessionRunner,
  row: SessionRow,
): Promise<ClearResult> {
  const ref = refOf(row);
  const pane = await runner.pane(ref, PANE_LINES, { styled: true });
  if (!pane.ok) return { failed: `pane: ${describeSessionError(pane.error)}` };
  const input = promptInput(pane.value);
  if (input.kind === "none")
    return {
      refused: "the pane does not show an idle input box",
    };
  if (input.kind !== "typed") return { empty: true };
  const length = (boxDraft(pane.value) ?? "").length;
  for (let n = 0; n < 2; n++) {
    const sent = await runner.sendKeys(ref, "Escape");
    if (!sent.ok) return { failed: `keys: ${describeSessionError(sent.error)}` };
  }
  const gone = await draftGone(deps, runner, ref);
  return gone === true ? { cleared: length } : { failed: gone === false ? "draft remains" : gone };
}

/** Reads the pane up to `CLEAR_READS` times: true once the box shows no draft; a failure text when a read fails. */
async function draftGone(
  deps: CliDeps,
  runner: SessionRunner,
  ref: SessionRef,
): Promise<boolean | string> {
  for (let n = 0; n < CLEAR_READS; n++) {
    try {
      await deps.clock.sleep(CLEAR_DELAY_MS);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    const after = await runner.pane(ref, PANE_LINES, { styled: true });
    if (!after.ok) return `pane: ${describeSessionError(after.error)}`;
    if (promptInput(after.value).kind !== "typed" && boxSeen(after.value)) return true;
  }
  return false;
}
