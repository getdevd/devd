import { createHash } from "node:crypto";
import type { MessageKind } from "../core/message-kinds.ts";
import type { PromptNudge, SessionRow, Store } from "../core/store.ts";
import type { CommandResult } from "../tick/types.ts";
import { holdTypedPrompt, restoreHold } from "./first-prompt.ts";
import { refOf } from "./ref.ts";
import type { SessionRunner } from "./runner.ts";
import { describeSessionError } from "./runner.ts";
import { HQ } from "./spawn.ts";
import { readIdle } from "./stalled-verify.ts";

/** Seconds with no activity from which a session with a prompt on screen counts as stuck. */
const STALL_AFTER_S = 180;
/** How many lines at the end of the pane are read. */
const PANE_LINES = 15;

/** Text that shows a refused tool request or a permission prompt. */
const PROMPT_PATTERNS: readonly string[] = [
  "Do you want to proceed",
  "Allow this tool",
  "permission to use",
  "was blocked",
  "request was refused",
];

/** A line that starts with one of these is later output, so an earlier match is history. */
const OUTPUT_MARKS: readonly string[] = ["●", "⏺", ">"];

type Deps = {
  readonly store: Store;
  /** True for a session that waits for its provider's usage limit to reset; the rule leaves it alone. */
  readonly quiet?: ((row: SessionRow) => boolean) | undefined;
  /** Cuts the idle seconds of a session to the time since the hold of its provider ended. */
  readonly capIdle?: ((row: SessionRow, idle: number | null) => number | null) | undefined;
  /** The runner of a session on this machine. */
  readonly runner: SessionRunner;
  /** Runs `devd <argv>`. */
  readonly tell: (
    argv: readonly string[],
    before: undefined,
    sendAs: undefined,
    kind: MessageKind,
  ) => Promise<CommandResult>;
};

const hashOf = (lines: readonly string[]): string =>
  createHash("sha256").update(lines.join("\n")).digest("hex");

/** True when a pattern matches and no later line starts with an output mark. */
function promptActive(lines: readonly string[]): boolean {
  let last = -1;
  lines.forEach((line, i) => {
    if (PROMPT_PATTERNS.some((p) => line.includes(p))) last = i;
  });
  if (last < 0) return false;
  return !lines.slice(last + 1).some((l) => OUTPUT_MARKS.some((m) => l.trimStart().startsWith(m)));
}

/** The pane's last lines, or null when the pane cannot be read. */
async function lastLines(runner: SessionRunner, ref: ReturnType<typeof refOf>) {
  const res = await runner.pane(ref, PANE_LINES);
  if (!res.ok) return null;
  const lines = res.value.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-PANE_LINES);
}

/** The last message the session received, made typable; null when it has none. */
function lastMessage(store: Store, id: string, name: string): string | null {
  try {
    const got = store.messagesOf([id, name]).filter((m) => m.to_addr === id || m.to_addr === name);
    const last = got[got.length - 1];
    if (last === undefined) return null;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters cannot be typed
    const text = last.text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    return text === "" || !text.isWellFormed() ? null : text;
  } catch {
    return null;
  }
}

/**
 * Nudges each running TL and EM on this machine that has shown no activity for 180 s with a
 * permission prompt on its screen: Escape, then a resend of its last message, then one tell
 * to its parent (the EM for a TL, the owner for an EM). One action per session per pass.
 * Returns the warnings.
 */
export async function nudgeStalledPrompts(deps: Deps): Promise<string[]> {
  const warnings: string[] = [];
  for (const row of deps.store.runningSessions()) {
    if ((row.role !== "tl" && row.role !== "em" && row.role !== "operator") || row.machine !== HQ)
      continue;
    if (deps.quiet?.(row) === true) continue;
    try {
      warnings.push(...(await nudgeOne(deps, row, row.role)));
    } catch (e) {
      warnings.push(`${row.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return warnings;
}

/** One session's pass: the initial reads, the record, and the one action. */
async function nudgeOne(
  deps: Deps,
  row: SessionRow,
  role: "tl" | "em" | "operator",
): Promise<string[]> {
  const ref = refOf(row);
  const lines = await lastLines(deps.runner, ref);
  const idle = await readIdle(deps.runner, row, deps.capIdle);
  if (!idle.ok) return [idle.warning];
  if (lines === null) return [`${row.name}: could not read the terminal`];
  const rec = decide(deps.store, row.session_id, lines, idle.idle);
  return rec === null ? [] : act(deps, row.session_id, row.name, role, ref, rec);
}

/**
 * Starts, keeps or clears the session's record for this pass. Returns the record to act on,
 * or null when the pass does nothing for the session.
 */
function decide(
  store: Store,
  id: string,
  lines: readonly string[],
  idle: number | null,
): (PromptNudge & { readonly justStored: boolean }) | null {
  const hash = hashOf(lines);
  const stalled = idle !== null && idle >= STALL_AFTER_S;
  const rec = store.promptNudge(id);
  if (rec === null) {
    if (!stalled || !promptActive(lines)) return null;
    const started: PromptNudge = {
      watermark: hash,
      state: "none",
      told: false,
      resendSkipped: false,
      typed: false,
    };
    store.savePromptNudge(id, started);
    return { ...started, justStored: false };
  }
  const changed = rec.watermark !== null && rec.watermark !== hash;
  if (changed || (rec.state === "none" && !stalled)) {
    store.clearPromptNudge(id);
    return null;
  }
  // A watermark that waits for a read after an action is stored by the first good read.
  if (rec.watermark !== null) return { ...rec, justStored: false };
  const stored = { ...rec, watermark: hash };
  store.savePromptNudge(id, stored);
  return { ...stored, justStored: true };
}

/** Does the one action the record's state calls for. */
async function act(
  deps: Deps,
  id: string,
  name: string,
  role: "tl" | "em" | "operator",
  ref: ReturnType<typeof refOf>,
  { justStored, ...rec }: PromptNudge & { readonly justStored: boolean },
): Promise<string[]> {
  const { store, runner } = deps;
  // The new state is stored first, so a re-read that fails or throws cannot repeat the action.
  const reread = async (next: PromptNudge): Promise<void> => {
    store.savePromptNudge(id, { ...next, watermark: null });
    const lines = await lastLines(runner, ref);
    if (lines !== null) store.savePromptNudge(id, { ...next, watermark: hashOf(lines) });
  };
  if (rec.state === "none") {
    const sent = await runner.sendKeys(ref, "Escape");
    if (!sent.ok) return [`${name}: ${describeSessionError(sent.error)}`];
    await reread({ ...rec, state: "escaped" });
    return [];
  }
  if (rec.state === "escaped") return resend(deps, id, name, ref, rec, reread);
  if (rec.told || justStored) return [];
  // The operator never speaks to the owner: its parent is em.
  const to = role === "em" ? "owner" : "em";
  const res = await deps.tell(
    [
      "tell",
      to,
      `session ${name} has shown no activity and its screen shows a permission prompt; Escape and a resend of its last message did not clear it. Check it with devd sessions.`,
      ...(to === "owner" ? ["--class", "BLOCKED", "--owner-must-clear"] : []),
    ],
    undefined,
    undefined,
    "prompt-stalled",
  );
  if (res.exitCode !== 0) return [`${name}: tell ${to} failed (exit ${res.exitCode})`];
  store.savePromptNudge(id, { ...rec, told: true });
  return [];
}

/**
 * Types the session's last message and presses Enter. Typed text is stored, so a failed Enter
 * is retried alone and the text is not typed twice.
 */
async function resend(
  deps: Deps,
  id: string,
  name: string,
  ref: ReturnType<typeof refOf>,
  rec: PromptNudge,
  reread: (next: PromptNudge) => Promise<void>,
): Promise<string[]> {
  const { store, runner } = deps;
  if (!rec.typed) {
    const text = lastMessage(store, id, name);
    if (text === null) {
      store.savePromptNudge(id, { ...rec, state: "resent", resendSkipped: true });
      return [];
    }
    // The hook skips this line as devd's own; the hash stays until a prompt reaches the hook.
    const earlier = holdTypedPrompt(store, name, text);
    const typed = await runner.sendKeys(ref, { text });
    if (!typed.ok) {
      await restoreHold(store, runner, ref, name, earlier, text);
      return [`${name}: ${describeSessionError(typed.error)}`];
    }
    await reread({ ...rec, typed: true });
  }
  // A retry of Enter keeps the hash of the text typed earlier; the last message may have changed.
  const entered = await runner.sendKeys(ref, "Enter");
  if (!entered.ok) return [`${name}: ${describeSessionError(entered.error)}`];
  await reread({ ...rec, state: "resent", typed: false });
  return [];
}
