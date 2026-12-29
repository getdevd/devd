import { z } from "zod";
import { err, ok, type Result } from "../../core/result.ts";

/** The part of Claude Code's PreToolUse hook input the guards read. */
const HookInput = z.looseObject({
  session_id: z.string(),
  cwd: z.string().min(1),
  hook_event_name: z.string(),
  tool_name: z.string().optional(),
  tool_input: z.looseObject({}).optional(),
  prompt: z.string().optional(),
});

const BashInput = z.looseObject({ command: z.string() });
const EditInput = z.looseObject({ file_path: z.string().min(1) });

export type HookInput = z.infer<typeof HookInput>;

/** Parses the JSON Claude Code writes to a hook's stdin. */
export function parseHookInput(text: string): Result<HookInput, string> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err("the hook input is not JSON");
  }
  const parsed = HookInput.safeParse(json);
  return parsed.success ? ok(parsed.data) : err(`bad hook input: ${z.prettifyError(parsed.error)}`);
}

/** The command of a Bash tool call. */
export function bashCommand(input: HookInput): Result<string, string> {
  const parsed = BashInput.safeParse(input.tool_input);
  return parsed.success ? ok(parsed.data.command) : err("the Bash tool input has no command");
}

/** The file an Edit or Write tool call changes. */
export function editPath(input: HookInput): Result<string, string> {
  const parsed = EditInput.safeParse(input.tool_input);
  return parsed.success ? ok(parsed.data.file_path) : err("the tool input has no file_path");
}

/**
 * Rust's `str::trim` and `trim_end` strip the Unicode White_Space property. JavaScript's strip a
 * different set (U+FEFF yes, U+0085 no), so a path that ends in either would name another file
 * to the guard than to Codex. The guard uses the Rust set.
 */
const TRIM_START = /^\p{White_Space}+/u;
const TRIM_END = /\p{White_Space}+$/u;
const trimEnd = (text: string): string => text.replace(TRIM_END, "");
const trimBoth = (text: string): string => trimEnd(text.replace(TRIM_START, ""));

const FILE_HEADER = /^\*\*\* (Add File|Update File|Delete File): (.+)$/;
const MOVE_HEADER = /^\*\*\* Move to: (.+)$/;

/**
 * Every file a Codex `apply_patch` call touches, read from its patch text the way Codex reads
 * it. A header is read only where a hunk starts; Codex trims both ends there, but only the end inside an update body. A path is kept as written. Inside an Add body only
 * a `+` line is text; inside an Update body a line that starts with a space, `+` or `-` is the
 * file's own text, whatever it says, so a context line that looks like a header is not one. A line
 * where a hunk starts that is no header is an error, as is a patch with no header: input the guard
 * cannot read is refused, never skipped.
 */
export function patchPaths(input: HookInput): Result<string[], string> {
  const parsed = BashInput.safeParse(input.tool_input);
  if (!parsed.success) return err("the apply_patch tool input has no patch");
  const scan: PatchScan = { paths: [], body: "none", justOpened: false };
  const lines = parsed.data.command.split("\n");
  for (const [i, raw] of lines.entries()) {
    // Rust `lines()` drops the `\r` of a `\r\n` ending.
    const line = i < lines.length - 1 && raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const unread = scanPatchLine(scan, line);
    if (unread !== null) return err(unread);
  }
  return scan.paths.length === 0 ? err("the patch names no file") : ok(scan.paths);
}

type PatchScan = { paths: string[]; body: PatchBody; justOpened: boolean };

/** Reads one line into `scan`; the text of an error when the line cannot be read, else null. */
function scanPatchLine(scan: PatchScan, line: string): string | null {
  const move =
    scan.body === "update" && scan.justOpened ? MOVE_HEADER.exec(trimEnd(line))?.[1] : undefined;
  scan.justOpened = false;
  if (move !== undefined && move !== "") {
    scan.paths.push(move);
    return null;
  }
  if (isPatchBody(scan.body, line)) return null;
  // A hunk starts here. Codex trims both ends of the line, except after an update body, where
  // only the end is trimmed: a leading space there would have made the line context.
  const text = scan.body === "update" ? trimEnd(line) : trimBoth(line);
  const header = FILE_HEADER.exec(text);
  const path = header?.[2];
  if (header === null || path === undefined || path === "") {
    scan.body = "none";
    return text === "" || text === "*** Begin Patch" || text === "*** End Patch"
      ? null
      : `the patch has a line the guard cannot read: ${text.slice(0, 80)}`;
  }
  scan.paths.push(path);
  scan.body = header[1] === "Add File" ? "add" : header[1] === "Update File" ? "update" : "none";
  scan.justOpened = scan.body === "update";
  return null;
}

type PatchBody = "none" | "add" | "update";

/** Whether the line is the file's own text inside the hunk body that is open. */
function isPatchBody(body: PatchBody, line: string): boolean {
  if (body === "add") return line.startsWith("+");
  if (body !== "update") return false;
  return (
    line === "" ||
    " +-".includes(line.charAt(0)) ||
    line.startsWith("@@") ||
    trimEnd(line) === "*** End of File"
  );
}
