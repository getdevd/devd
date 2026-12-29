import { z } from "zod";
import type { CauseRun } from "./store.ts";

const Blames = z.enum(["code", "gate", "environment"]);

/** What a card text states about the cause of a failure, read from its fixed lines. */
export type Cause = {
  readonly command: string;
  readonly blames: z.infer<typeof Blames>;
  readonly quotes: readonly string[];
};

/** The result of reading a card text: no cause lines, faulty cause lines, or a cause. */
export type CauseRead =
  | { readonly status: "none" }
  | { readonly status: "faulty"; readonly reason: string }
  | { readonly status: "cause"; readonly cause: Cause };

const LABELS: readonly string[] = ["Failing command:", "Cause of failure:", "Blames:", "Quote:"];

/** The lines of the text that are outside code fences. A fence closes only with its own character, at least as long. */
function proseLines(text: string): string[] {
  const out: string[] = [];
  let open: { char: string; length: number } | null = null;
  for (const line of text.split("\n")) {
    const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const run = opener?.[1] ?? "";
    if (open === null) {
      // A backtick fence has no backtick in its info string.
      if (opener !== null && !(run.startsWith("`") && (opener[2] ?? "").includes("`")))
        open = { char: run.charAt(0), length: run.length };
      else out.push(line);
    } else if (
      opener !== null &&
      run.charAt(0) === open.char &&
      run.length >= open.length &&
      (opener[2] ?? "").trim() === ""
    ) {
      open = null;
    }
  }
  return out;
}

/** The `Failing command` of a card text, or null when it has no well-formed line. */
export function failingCommandOf(text: string): string | null {
  for (const line of proseLines(text)) {
    const m = /^\s*Failing command:\s*`([^`]+)`\s*$/.exec(line);
    if (m !== null) return (m[1] ?? "").trim() || null;
  }
  return null;
}

/**
 * Reads the four cause lines of a card text, outside code fences. A text with none of them is not
 * read. A text with any of them must hold all four kinds, and one `Blames` line.
 */
export function readCause(text: string): CauseRead {
  const lines = proseLines(text);
  const starts = (label: string) => lines.filter((l) => l.trimStart().startsWith(label));
  if (LABELS.every((l) => starts(l).length === 0)) return { status: "none" };
  const commands = lines.flatMap((l) => {
    const m = /^\s*Failing command:\s*`([^`]+)`\s*$/.exec(l);
    return m === null ? [] : [(m[1] ?? "").trim()];
  });
  const [command] = commands;
  if (command === undefined || command === "")
    return {
      status: "faulty",
      reason: "the text has no line `Failing command:` followed by one backticked command",
    };
  if (commands.length > 1)
    return { status: "faulty", reason: "the text has more than one `Failing command:` line" };
  const cause = lines.filter((l) => /^\s*Cause of failure:\s*\S/.test(l));
  if (cause.length === 0)
    return { status: "faulty", reason: "the text has no line `Cause of failure:` with a sentence" };
  const blames = lines.flatMap((l) => {
    const m = /^\s*Blames:\s*(\S+)\s*$/.exec(l);
    const kind = Blames.safeParse(m?.[1]);
    return kind.success ? [kind.data] : [];
  });
  if (blames.length !== 1)
    return {
      status: "faulty",
      reason:
        blames.length === 0
          ? "the text has no line `Blames: code`, `Blames: gate` or `Blames: environment`"
          : "the text has more than one `Blames:` line",
    };
  const quotes = lines.flatMap((l) => {
    const m = /^\s*Quote:\s*"(.*)"\s*$/.exec(l);
    return m === null ? [] : [m[1] ?? ""];
  });
  if (quotes.length === 0)
    return {
      status: "faulty",
      reason: 'the text has no line `Quote:` followed by a text in "double quotes"',
    };
  return { status: "cause", cause: { command, blames: blames[0] ?? "code", quotes } };
}

/** The whole lines of an output, white space at both ends ignored, without empty lines. */
function linesOf(output: string): Set<string> {
  return new Set(
    output
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== ""),
  );
}

/** The runs that count for a cause: those of its command, oldest first. */
function countedRuns(cause: Cause, runs: readonly CauseRun[]): CauseRun[] {
  return runs.filter((r) => r.command === cause.command);
}

/** Why the stored runs do not support the cause, or null when they do (rules of `spec-no-repro`). */
export function causeRefusal(cause: Cause, runs: readonly CauseRun[], card: string): string | null {
  const counted = countedRuns(cause, runs);
  if (counted.length === 0)
    return `no run of the failing command exists; run: devd card reproduce --card ${card}`;
  const failed = counted.filter((r) => r.exit_code !== 0);
  const passed = counted.filter((r) => r.exit_code === 0);
  if (failed.length === 0) return "no run of the failing command has a non-zero exit code";
  const failedLines = failed.map((r) => linesOf(r.output));
  const passedLines = passed.map((r) => linesOf(r.output));
  const inAny = (sets: readonly Set<string>[], q: string) => sets.some((s) => s.has(q));
  for (const q of cause.quotes) {
    const quote = q.trim();
    if (quote === "" || !inAny([...failedLines, ...passedLines], quote))
      return `a Quote is not a whole line of the output of a stored run: "${q}"`;
  }
  const quoted = (sets: readonly Set<string>[]) => cause.quotes.some((q) => inAny(sets, q.trim()));
  if (!quoted(failedLines)) return "no Quote is a line of a run with a non-zero exit code";
  if (cause.blames !== "code") {
    if (passed.length === 0)
      return `Blames: ${cause.blames} needs a run of the same command with exit code 0 on the base`;
    if (!quoted(passedLines))
      return `Blames: ${cause.blames} needs a Quote that is a line of a run with exit code 0`;
  }
  return null;
}

/** The counted runs, as the text the spec reviewer reads after the card text. */
export function runsBlock(cause: Cause, runs: readonly CauseRun[]): string {
  const counted = countedRuns(cause, runs);
  const shown = counted.map(
    (r, i) =>
      `Run ${i + 1}: base ${r.base.slice(0, 12)}, exit code ${r.exit_code}\n${"```"}\n${r.output}\n${"```"}`,
  );
  return `Stored runs of the failing command \`${cause.command}\` on the base, made by devd:\n\n${shown.join("\n\n")}`;
}

/** The `Blames:` kind of a card text; `code` when the text has no well-formed line. */
export function blamesOf(text: string): z.infer<typeof Blames> {
  for (const line of proseLines(text)) {
    const kind = Blames.safeParse(/^\s*Blames:\s*(\S+)\s*$/.exec(line)?.[1]);
    if (kind.success) return kind.data;
  }
  return "code";
}
