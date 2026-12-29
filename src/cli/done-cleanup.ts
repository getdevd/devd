import { z } from "zod";
import { cleanDoneUnit } from "../sessions/done-cleanup.ts";
import { HQ } from "../sessions/spawn.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { openSessionDeps } from "./sessions.ts";

const USAGE = `usage: devd done-cleanup <session-id>

Internal. Waits for the caller that recorded the done to finish, then stops the unit of the
session if it still runs. A failure is an event, not an exit code: the tick retries it.
`;

/** The time (ms) the caller of a done gets to finish its own work before the unit is stopped. */
const DONE_CLEANUP_GRACE_MS = 30_000;

/** `devd done-cleanup <session-id>`: internal, so not in devd's command list. */
export async function doneCleanupCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd done-cleanup: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "done-cleanup");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    await deps.clock.sleep(DONE_CLEANUP_GRACE_MS);
    await cleanDoneUnit(parsed.value.positionals[0], { ...opened.value, hq: HQ });
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}
