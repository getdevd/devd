import { join } from "node:path";
import { devdHome, loadConfig } from "../core/config.ts";
import { Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import type { CliDeps } from "./deps.ts";

/** The name prefix of a retro session. */
const RETRO_PREFIX = "retro:";

/** The one refusal text of a retro session that runs any other command. */
const RETRO_REFUSAL =
  "devd: refused: a retro session runs only `devd gap list`, `devd gap resource merge`, `devd gap resource unmerge`, `devd retro finding add` and `devd retro propose`\n";

/** True for the five commands a retro session may run, and the hook calls of its own tools. */
function allowed(argv: readonly string[]): boolean {
  const [name, sub, third] = argv;
  if (name === "hook") return true;
  if (name === "retro") return (sub === "finding" && third === "add") || sub === "propose";
  if (name !== "gap") return false;
  return sub === "list" || (sub === "resource" && (third === "merge" || third === "unmerge"));
}

/**
 * The gate of `main` for a session named `retro:*`: it may run `devd gap list`, `devd gap
 * resource merge`, `devd gap resource unmerge`, `devd retro finding add` and `devd retro propose`, and the hook calls of its tools; any other
 * command is refused. The store is opened read-only. Null when the call may run.
 */
export function retroRefusal(argv: readonly string[], deps: CliDeps): string | null {
  const id = deps.env.DEVD_SESSION_ID;
  if (id === undefined || id === "" || allowed(argv)) return null;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return null;
  const opened = Store.openReadOnly(config.value.db_path ?? join(home, "devd.db"), deps.clock);
  if (!opened.ok) return null;
  try {
    // A row the store cannot read is no retro session: the command goes on to its own checks.
    const caller = callerOf(deps.env, opened.value);
    if (!caller.ok || caller.value.kind !== "session") return null;
    const name = opened.value.getSession(caller.value.from)?.name ?? "";
    return name.startsWith(RETRO_PREFIX) ? RETRO_REFUSAL : null;
  } catch {
    return null;
  } finally {
    opened.value.close();
  }
}
