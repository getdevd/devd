/** Styled Claude Code prompt boxes, as `capture-pane -e -p -J` printed them on 17 October. */
export const ESC = "\x1b";
const NBSP = " ";
export const RULE = "─".repeat(40);
const PAD = " ".repeat(20);

/** A box with the given text after the mark, inside two rules. */
export const boxOf = (afterMark: string): string =>
  ["", RULE, `${ESC}[39m❯${NBSP}${afterMark}${PAD}`, RULE, "  footer"].join("\n");

const dim = (w: string): string => `${ESC}[2m${w}${ESC}[0m`;

export const EMPTY = boxOf("");
export const DIM_WORDS = boxOf(
  `${dim("Try ")}${ESC}[39m${ESC}[49m ${dim('"fix ')}${ESC}[39m${ESC}[49m ${dim("typecheck ")}${ESC}[39m${ESC}[49m ${ESC}[2merrors"`,
);
export const DIM_RUN = boxOf(`${ESC}[2mTry "fix typecheck errors"${ESC}[0m`);
export const TYPED = boxOf("hello typed text");
export const MIXED = boxOf(`${ESC}[2mTry ${ESC}[22m typed`);
export const COLOUR = boxOf(`${ESC}[38;5;246mfoo`);
export const SPINNER = [`${ESC}[38;5;131m*${ESC}[39m Wibbling… (4s · ↓ 4 tokens)`, EMPTY].join(
  "\n",
);
export const DIALOG = [
  RULE,
  `❯ 1. Yes, I trust this folder`,
  RULE,
  "Enter to confirm · Esc to cancel",
].join("\n");

/** The text with its SGR codes removed, as `capture-pane` prints it without `-e`. */
export const stripSgr = (t: string): string => t.replace(new RegExp(`${ESC}\\[[0-9;:]*m`, "g"), "");

const RULE80 = "─".repeat(80);
const tail = (above: string, footer: string): string =>
  [above, RULE80, `❯${NBSP}`, RULE80, footer].join("\n");

/** Real tails from Claude Code 2.1.302 on 17 October: the box is empty while an answer streams. */
export const STREAMING = tail(
  "  The flow happens through two main mechanisms. The first is internal",
  "  ⏸ manual mode on · esc to interrupt · ← 1 agent",
);
export const IDLE_DONE = tail(
  "✻ Crunched for 4s · done 8:55 AM",
  "  ⏸ manual mode on · ? for shortcuts · ← 1 agent",
);
export const BYPASS_BUSY = tail(
  "  The flow happens through two main mechanisms. The first is internal",
  "  ⏵⏵ bypass permissions on · esc to interrupt",
);
export const ESC_UPPER = tail(
  "  The flow happens through two main mechanisms. The first is internal",
  "  ⏵⏵ bypass permissions on · Esc to interrupt",
);

/** An idle 80-column pane: a notice block above a box whose dim suggestion wraps onto two lines. */
const wrappedBox = (second: string): string =>
  [
    "  ⚠ Update available: run `claude update` to install the new version",
    "  ⎿  Tip: use /clear to start a new conversation",
    "",
    RULE80,
    `${ESC}[39m❯${NBSP}${ESC}[2mTry "fix the failing typecheck errors in the pane parser and run${ESC}[0m`,
    `  ${second}`,
    RULE80,
    "  ⏵⏵ bypass permissions on · ? for shortcuts",
  ].join("\n");

const WRAP_REST = `${ESC}[2mthe unit tests again"${ESC}[0m`;
export const WRAPPED_SUGGESTION = wrappedBox(WRAP_REST);
/** The same box with one typed character on the second line; the first line stays dim. */
export const WRAPPED_SECOND_TYPED = wrappedBox(`${ESC}[2mthe unit tests again"${ESC}[0mx`);

/** An idle box under a finished or a running wait line. */
export const waitingAbove = (line: string): string =>
  [
    line,
    "",
    RULE80,
    `${ESC}[39m❯${NBSP}`,
    RULE80,
    "  ⏵⏵ bypass permissions on · ? for shortcuts",
  ].join("\n");
