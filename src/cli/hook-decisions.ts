import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import {
  decisionsFit,
  decisionsForRole,
  decisionsPrint,
  decisionsSummaryPrint,
} from "../core/decisions.ts";
import { guidanceFor } from "../core/owner-guidance.ts";
import type { CliDeps } from "./deps.ts";
import { openStore } from "./hook-messages.ts";

export {
  DECISIONS_PRINT_MAX_CHARS,
  decisionsFit,
  decisionsPrint,
  decisionsSummaryPrint,
} from "../core/decisions.ts";

const SessionStartInput = z.object({ source: z.string() });

/** The `source` of the hook input, or null when the input is not JSON or has none. */
function sourceOf(raw: string): string | null {
  try {
    const parsed = SessionStartInput.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.source : null;
  } catch {
    return null;
  }
}

/**
 * The SessionStart hook. An EM, TL, Engineer or Planner session gets the owner's standing decisions printed
 * into its context, whatever the source of the start. Only the shared decisions and those of its own role print. Any other session gets nothing.
 * It never fails: a problem with the file is told in the print.
 */
export async function sessionStartHook(
  deps: CliDeps,
): Promise<{ readonly source: string | null; readonly chars: number }> {
  const source = sourceOf(await deps.readStdin());
  const role = deps.env.DEVD_ROLE;
  if (
    (deps.env.DEVD_SESSION_ID ?? "") === "" ||
    (role !== "em" &&
      role !== "operator" &&
      role !== "tl" &&
      role !== "engineer" &&
      role !== "planner")
  )
    return { source, chars: 0 };
  if (role === "em") printGuidance(deps);
  const path = join(devdHome(deps.env), "decisions.md");
  let text: string;
  try {
    text = decisionsForRole(readFileSync(path, "utf8"), role);
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT"))
      deps.out(
        `devd: cannot read the owner's standing decisions file ${path}. Read it yourself before you answer a question.\n`,
      );
    return { source, chars: 0 };
  }
  if (text.trim() === "") return { source, chars: 0 };
  if (!decisionsFit(path, text)) {
    deps.out(decisionsSummaryPrint(path, text));
    return { source, chars: 0 };
  }
  deps.out(decisionsPrint(path, text));
  return { source, chars: text.length };
}

/** Prints the owner's guidance page at each start, resume and compaction of the `em` session. */
function printGuidance(deps: CliDeps): void {
  const opened = openStore(deps);
  if (opened === null) return;
  try {
    deps.out(guidanceFor(opened.store, devdHome(deps.env), opened.id, true).print);
  } catch {
    // The page is advice: a store that cannot be written must not stop the session start.
  } finally {
    opened.store.close();
  }
}
