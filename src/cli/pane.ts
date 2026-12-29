import { z } from "zod";
import { savedEndedPane } from "../sessions/ended-pane.ts";
import { describeLifecycleError, findSession, runnerOf } from "../sessions/lifecycle.ts";
import { refOf } from "../sessions/ref.ts";
import { describeSessionError } from "../sessions/runner.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { openSessionDeps, ownerWaitOf, waitOf } from "./sessions.ts";

const DEFAULT_PANE_LINES = 40;
const MIN_PANE_LINES = 1;
const MAX_PANE_LINES = 200;

const PANE_USAGE = `usage: devd pane <session> [--lines <n>]

  <session>    a session name (eng:A-1), address (hq/eng:A-1) or session id
  --lines <n>  how many lines to print, ${MIN_PANE_LINES} to ${MAX_PANE_LINES} (default ${DEFAULT_PANE_LINES})

Prints the last lines of the session's terminal, on this machine or another. Read-only:
it sends no keys and changes nothing. For an ended session it prints the last 200 lines and the exit status that devd saved
when the session ended, kept 7 days. Exits 1 when it has neither a live pane nor a saved one.
`;

const Lines = z
  .string()
  .regex(/^\d+$/, `--lines must be a whole number from ${MIN_PANE_LINES} to ${MAX_PANE_LINES}`)
  .transform(Number)
  .pipe(
    z
      .number()
      .min(MIN_PANE_LINES, `--lines must be from ${MIN_PANE_LINES} to ${MAX_PANE_LINES}`)
      .max(MAX_PANE_LINES, `--lines must be from ${MIN_PANE_LINES} to ${MAX_PANE_LINES}`),
  );

/** The text without its trailing blank lines, ending in one newline; empty stays empty. */
function trimmed(text: string): string {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** `devd pane <session> [--lines <n>]`. */
export async function paneCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    { lines: { type: "string" } },
    z.strictObject({ lines: Lines.optional() }),
    z.tuple([z.string().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd pane: ${parsed.error}\n${PANE_USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "pane");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const lines = parsed.value.flags.lines ?? DEFAULT_PANE_LINES;
  try {
    const key = parsed.value.positionals[0];
    const row = findSession(opened.value.store, key);
    if (row === null) {
      deps.err(`devd pane: ${describeLifecycleError({ kind: "not-found", session: key })}\n`);
      return EXIT_FAIL;
    }
    const runner = runnerOf(row, opened.value);
    const wait = waitOf(row, deps.clock.now());
    if (wait !== null) deps.out(`waiting: ${wait.reason} (${wait.minutes_left}m left)\n`);
    const ownerWait = ownerWaitOf(opened.value.store, row, deps.clock.now());
    if (ownerWait !== null) deps.out(`${ownerWait}\n`);
    // An ended session has no pane: print the one saved when it ended, if devd kept it.
    const noPane = () => {
      const saved = savedEndedPane(deps.env, row.session_id);
      if (saved !== null) {
        deps.out(saved);
        return EXIT_OK;
      }
      deps.err(`no live pane for ${key}\n`);
      return EXIT_FAIL;
    };
    if (row.status === "gone") return noPane();
    const status = await runner.status(refOf(row));
    if (!status.ok) {
      deps.err(`devd pane: ${describeSessionError(status.error)}\n`);
      return EXIT_FAIL;
    }
    if (status.value === "stopped") return noPane();
    const res = await runner.pane(refOf(row), lines);
    if (!res.ok) {
      if (res.error.kind === "pane-failed" && res.error.gone === true) return noPane();
      deps.err(`devd pane: ${describeSessionError(res.error)}\n`);
      return EXIT_FAIL;
    }
    deps.out(trimmed(res.value));
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}
