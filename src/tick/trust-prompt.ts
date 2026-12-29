import type { SessionRef, SessionRunner } from "../sessions/runner.ts";

const PROMPT_TEXT = "Yes, I trust this folder";
const OUTPUT_MARKS = ["●", "⏺", ">"];
/** Most keys sent to one session for this prompt. */
const MAX_SENDS = 3;

/** Lines around the "Yes" choice that can hold the marker of the selected choice. */
const CHOICE_WINDOW = 3;
const WORKSPACE_LABEL = "Accessing workspace";

/** True when the pane ends at the workspace trust prompt: no output mark follows its choice line. */
export function trustPromptShown(lines: readonly string[]): boolean {
  const at = lines.findLastIndex((l) => l.includes(PROMPT_TEXT));
  if (at < 0) return false;
  return !lines.slice(at + 1).some((l) => {
    const t = l.trimStart();
    return OUTPUT_MARKS.some((m) => t.startsWith(m));
  });
}

/** Where the marker `❯` stands, as seen from the "Yes" choice; null when no marker is readable. */
export function trustPromptSelection(lines: readonly string[]): "yes" | "above" | "below" | null {
  const yes = lines.findLastIndex((l) => l.includes(PROMPT_TEXT));
  if (yes < 0) return null;
  for (let i = Math.max(0, yes - CHOICE_WINDOW); i <= yes + CHOICE_WINDOW; i++) {
    if (!(lines[i] ?? "").trimStart().startsWith("❯")) continue;
    return i === yes ? "yes" : i < yes ? "above" : "below";
  }
  return null;
}

/** The folder the prompt names (the lines after "Accessing workspace", joined); null when it names none. */
export function trustPromptFolder(lines: readonly string[]): string | null {
  const at = lines.findLastIndex((l) => l.includes(WORKSPACE_LABEL));
  if (at < 0) return null;
  const parts: string[] = [];
  for (const raw of lines.slice(at + 1)) {
    const t = raw.trim();
    if (t === "") {
      if (parts.length > 0) break;
      continue;
    }
    parts.push(t);
  }
  return parts.length === 0 ? null : parts.join("");
}

const bare = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** True when the prompt names no folder, or names one of `folders`. devd trusts no other folder. */
export function trustPromptFolderOk(lines: readonly string[], folders: readonly string[]): boolean {
  const named = trustPromptFolder(lines);
  return named === null || folders.some((f) => bare(f) === bare(named));
}

/** Reads the pane again: "yes" when it still shows the prompt of an allowed folder with the marker on "Yes". */
async function onYes(
  read: () => Promise<readonly string[] | null>,
  folders: readonly string[],
): Promise<"yes" | "no" | "error"> {
  let again: readonly string[] | null;
  try {
    again = await read();
  } catch {
    return "error";
  }
  const ok =
    again !== null &&
    trustPromptShown(again) &&
    trustPromptFolderOk(again, folders) &&
    trustPromptSelection(again) === "yes";
  return ok ? "yes" : "no";
}

/** Presses one key; false when the send fails or throws. */
async function pressKey(
  runner: SessionRunner,
  ref: SessionRef,
  key: "Enter" | "Down" | "Up",
): Promise<boolean> {
  try {
    return (await runner.sendKeys(ref, key)).ok;
  } catch {
    return false;
  }
}

/** The latest pane hash a key was sent for, and the attempts made, per session id. */
export const trustPromptMemory = new Map<string, { hash: string; sends: number }>();

export function resetTrustPromptMemory(): void {
  trustPromptMemory.clear();
}

/**
 * Answers "Yes, I trust this folder" on a pane that shows the trust prompt. It presses Enter only
 * when the marker is on "Yes". With the marker on another choice it presses Up or Down once, reads
 * the pane with `read`, and presses Enter only when the marker then stands on "Yes". It presses
 * nothing when the marker is unreadable or the prompt names a folder that is not in `folders`.
 * It acts once per pane hash and at most 3 times per session; a failed send is not remembered,
 * so the next tick retries. "sent" means Enter went out.
 */
export async function clearTrustPrompt(
  runner: SessionRunner,
  ref: SessionRef,
  sessionId: string,
  hash: string,
  lines: readonly string[],
  folders: readonly string[],
  read: () => Promise<readonly string[] | null>,
): Promise<"sent" | "seen" | "failed"> {
  const prior = trustPromptMemory.get(sessionId);
  if (prior !== undefined && (prior.hash === hash || prior.sends >= MAX_SENDS)) return "seen";
  if (!trustPromptFolderOk(lines, folders)) return "seen";
  const first = trustPromptSelection(lines);
  if (first === null) return "seen";
  const remember = (): void => {
    trustPromptMemory.set(sessionId, { hash, sends: (prior?.sends ?? 0) + 1 });
  };
  if (first === "yes") {
    if (!(await pressKey(runner, ref, "Enter"))) return "failed";
    remember();
    return "sent";
  }
  if (!(await pressKey(runner, ref, first === "above" ? "Down" : "Up"))) return "failed";
  remember();
  const moved = await onYes(read, folders);
  if (moved !== "yes") return moved === "error" ? "failed" : "seen";
  return (await pressKey(runner, ref, "Enter")) ? "sent" : "failed";
}
