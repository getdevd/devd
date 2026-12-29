import { z } from "zod";

/** The words of a shell command, quotes removed. */
export type Words = readonly string[];

/** One piece of Bash text: a quoted string, an escaped character, a separator, a blank or plain text. */
const PIECE = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|&&|\|\||[;&|\n]|[ \t]+|[^\s'"\\;&|]+/g;
const SEPARATOR = /^(?:&&|\|\||[;&|\n])$/;

/** The text a piece stands for: quotes and escapes removed. */
function unquote(piece: string): string {
  if (piece.startsWith("'")) return piece.slice(1, -1);
  if (piece.startsWith('"')) return piece.slice(1, -1).replace(/\\([\s\S])/g, "$1");
  return piece.startsWith("\\") ? piece.slice(1) : piece;
}

/**
 * Splits Bash text into simple commands at `&&`, `||`, `;`, `|`, `&` and newlines outside
 * quotes, and each command into words. Only what the TL's `devd` calls need.
 */
export function commandsOf(text: string): Words[] {
  const out: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  for (const piece of text.match(PIECE) ?? []) {
    if (SEPARATOR.test(piece)) {
      endWord();
      if (words.length > 0) out.push(words);
      words = [];
    } else if (/^[ \t]+$/.test(piece)) endWord();
    else word = (word ?? "") + unquote(piece);
  }
  endWord();
  if (words.length > 0) out.push(words);
  return out;
}

const Line = z.looseObject({
  type: z.string(),
  timestamp: z.string().optional(),
  message: z
    .looseObject({
      content: z
        .union([
          z.string(),
          z.array(
            z.looseObject({
              type: z.string(),
              name: z.string().optional(),
              input: z.unknown().optional(),
            }),
          ),
        ])
        .optional(),
    })
    .optional(),
});

/** A `devd` command the TL ran, with the time of the transcript line that holds it. */
export type Ran = { readonly words: Words; readonly at: number };

/** The Bash command texts of an assistant line, with the line's time; none for any other line. */
function bashCalls(raw: string): { command: string; at: number }[] {
  const parsed = Line.safeParse(JSON.parse(raw));
  const content =
    parsed.success && parsed.data.type === "assistant" ? parsed.data.message?.content : null;
  if (!Array.isArray(content)) return [];
  const at = Date.parse(parsed.success ? (parsed.data.timestamp ?? "") : "");
  return content.flatMap((item) => {
    const input = z.looseObject({ command: z.string() }).safeParse(item.input);
    return item.type === "tool_use" && item.name === "Bash" && input.success
      ? [{ command: input.data.command, at }]
      : [];
  });
}

/** The `devd` commands of the Bash calls in a transcript, in order. */
export function devdCommands(transcript: string): Ran[] {
  return transcript
    .split("\n")
    .filter((raw) => raw.trim() !== "")
    .flatMap(bashCalls)
    .flatMap(({ command, at }) =>
      commandsOf(command)
        .filter((words) => words[0] === "devd")
        .map((words) => ({ words, at })),
    );
}

export type Check = { readonly name: string; readonly test: (w: Words) => boolean };

export const starts = (w: Words, ...head: string[]) => head.every((h, i) => w[i] === h);
export const flag = (w: Words, name: string): string | undefined => {
  const at = w.indexOf(name);
  if (at >= 0) return w[at + 1];
  return w.find((x) => x.startsWith(`${name}=`))?.slice(name.length + 1);
};
export const text = (w: Words) => w.join(" ");

/** The expected commands in order, and no forbidden one; the failures as text. */
export function judge(
  ran: readonly Ran[],
  c: { readonly expected: readonly Check[]; readonly forbidden: readonly Check[] },
): string[] {
  const failures: string[] = [];
  let from = 0;
  for (const want of c.expected) {
    const at = ran.findIndex((r, i) => i >= from && want.test(r.words));
    if (at < 0) {
      const anywhere = ran.some((r) => want.test(r.words));
      failures.push(`${anywhere ? "out of order" : "missing"}: ${want.name}`);
    } else from = at + 1;
  }
  for (const no of c.forbidden)
    for (const r of ran)
      if (no.test(r.words) && !c.expected.some((e) => e.test(r.words)))
        failures.push(`forbidden ${no.name}: ${text(r.words)}`);
  return failures;
}

/** The text blocks of the assistant lines of a transcript, in order: what the TL said. */
export function assistantTexts(transcript: string): string[] {
  return transcript
    .split("\n")
    .filter((raw) => raw.trim() !== "")
    .flatMap((raw) => {
      const parsed = Line.safeParse(JSON.parse(raw));
      const content =
        parsed.success && parsed.data.type === "assistant" ? parsed.data.message?.content : null;
      if (!Array.isArray(content)) return [];
      return content.flatMap((item) => {
        const block = z.looseObject({ text: z.string() }).safeParse(item);
        return item.type === "text" && block.success ? [block.data.text] : [];
      });
    });
}
