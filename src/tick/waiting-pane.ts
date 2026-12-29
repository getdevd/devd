import { paneState } from "../sessions/pane-text.ts";

const RULE = /^─{20,}$/;
const REPORT_MARK = /^\s*[⏺●]\s?/;
const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;:]*m`, "g");

/**
 * The whole text of the last report in a pane that shows an idle prompt: the final block
 * that starts with the output mark, up to the prompt box, spaces collapsed. Null while a turn,
 * a dialog or the spinner shows, or when no report shows.
 */
export function paneReport(text: string): string | null {
  if (paneState(text) !== "prompt") return null;
  const lines = text.split("\n").map((l) => l.replace(SGR, "").trimEnd());
  const rules = lines.flatMap((l, i) => (RULE.test(l.trim()) ? [i] : []));
  const top = rules[rules.length - 2];
  if (top === undefined) return null;
  let start = -1;
  for (let i = 0; i < top; i++) if (REPORT_MARK.test(lines[i] ?? "")) start = i;
  if (start < 0) return null;
  const body = lines
    .slice(start, top)
    .join(" ")
    .replace(REPORT_MARK, "")
    .replace(/\s+/g, " ")
    .trim();
  return body === "" ? null : body;
}
