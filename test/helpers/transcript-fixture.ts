import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type U = [number, number, number, number];

/** A usage with the four counts n, 10n, 100n and 1000n, so a sum shows which entries it holds. */
function u(n: number): U {
  return [n, 10 * n, 100 * n, 1000 * n];
}

/** One `assistant` line as Claude Code writes it; `id` undefined writes a message without one. */
export function assistant(id: string | undefined, usage: U, over: object = {}): string {
  return JSON.stringify({
    type: "assistant",
    isSidechain: false,
    sessionId: "s",
    message: {
      ...(id === undefined ? {} : { id }),
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      usage: {
        input_tokens: usage[0],
        cache_read_input_tokens: usage[1],
        cache_creation_input_tokens: usage[2],
        output_tokens: usage[3],
        service_tier: "standard",
      },
    },
    ...over,
  });
}

/** The relative paths of the extra files, in the reverse of byte-sorted order. */
export const EXTRA_REVERSED = ["z.jsonl", "a/y.jsonl", "a/b/c/x.jsonl"];

/** The main file: M1 (two entries), M2, M3, P, two sidechain messages, two unnamed, a cut line. */
export const MAIN_TEXT = [
  assistant("M1", u(1)),
  assistant("M1", u(1)),
  assistant("M2", u(2)),
  assistant("M3", u(3)),
  assistant("P", u(4)),
  assistant("SA", u(5), { isSidechain: true }),
  assistant("SB", u(6), { isSidechain: true }),
  assistant(undefined, u(7)),
  assistant(undefined, u(7)),
  assistant("CUT", u(99)).slice(0, 40),
].join("\n");

const Z_TEXT = [assistant("P", u(8)), assistant("Q", u(9)), assistant("R", u(10))].join("\n");
const Y_TEXT = assistant("Q", u(11));
const X_TEXT = [assistant("S", u(12)), assistant("T", u(13))].join("\n");

/**
 * Writes the four-file fixture under `<projectsDir>/proj/` and returns the main file's
 * path. Counted: M1 M2 M3 (1+2+3), P at z (8), SA SB (5+6), the unnamed (7+7), Q at z (9),
 * R (10), S T (12+13) = 83 input; the other counts are 10, 100 and 1000 times that.
 */
export function writeFixture(projectsDir: string, sessionId: string): string {
  const main = join(projectsDir, "proj", `${sessionId}.jsonl`);
  const files: [string, string][] = [
    [main, MAIN_TEXT],
    [join(dirname(main), sessionId, "z.jsonl"), Z_TEXT],
    [join(dirname(main), sessionId, "a", "y.jsonl"), Y_TEXT],
    [join(dirname(main), sessionId, "a", "b", "c", "x.jsonl"), X_TEXT],
  ];
  for (const [path, text] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return main;
}

/** The exact figures of the fixture, written out by hand. */
export const COUNTED = {
  input: 83,
  cache_read: 830,
  cache_creation: 8300,
  output: 83000,
  total: 92213,
};
/** The main file's non-sidechain messages: M1 M2 M3 P (1+2+3+4) and the unnamed (7+7) = 24. */
export const MAIN_ONLY = {
  input: 24,
  cache_read: 240,
  cache_creation: 2400,
  output: 24000,
  total: 26664,
};
/** counted - main_only = 59. */
export const EXTRA = {
  input: 59,
  cache_read: 590,
  cache_creation: 5900,
  output: 59000,
  total: 65549,
};
/** Every entry, no dedupe: counted + the second M1 (1) + P in main (4) + Q in y (11) = 99. */
export const ENTRY_SUM = {
  input: 99,
  cache_read: 990,
  cache_creation: 9900,
  output: 99000,
  total: 109989,
};
