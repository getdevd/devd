/**
 * Linear stores a description as parsed markdown and writes it back escaped: a lone `~` comes
 * back as `\~`, a backslash as `\\`, a lone `*` or `_` as `\*` or `\_`. Code spans and fenced
 * blocks are left as they are. These two functions make a card text survive that: the write side
 * pre-escapes the two characters that are ambiguous (`\` and `~`), the read side removes every
 * escape Linear adds. Both skip code.
 */

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const SPAN = /(`+)(?:[^`]|(?!\1(?!`))`+)*?\1(?!`)/g;

/** Applies `fn` to the text outside code spans and fenced blocks, line by line. */
function outsideCode(text: string, fn: (plain: string) => string): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      const m = FENCE.exec(line);
      if (fence !== null) {
        const close = m?.[1];
        if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) {
          fence = null;
        }
        return line;
      }
      if (m?.[1] !== undefined) {
        fence = m[1];
        return line;
      }
      let out = "";
      let last = 0;
      for (const span of line.matchAll(SPAN)) {
        out += fn(line.slice(last, span.index)) + span[0];
        last = span.index + span[0].length;
      }
      return out + fn(line.slice(last));
    })
    .join("\n");
}

/** The text to send to Linear: `\` and `~` escaped, so Linear parses them as literal characters. */
export function escapeForTracker(text: string): string {
  return outsideCode(text, (plain) => plain.replace(/[\\~]/g, "\\$&"));
}

/** The text a card holds: the escapes Linear wrote are removed, left to right. */
export function unescapeFromTracker(text: string): string {
  return outsideCode(text, (plain) => plain.replace(/\\([\\~*_])/g, "$1"));
}
