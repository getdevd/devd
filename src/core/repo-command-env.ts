import { isAbsolute, join, relative } from "node:path";
import { devdHome } from "./config.ts";

/**
 * The environment for a command of a repo that devd runs (setup, lint, tests, the push hook).
 * Only set variables are kept. A `TMPDIR` that devd made for a session (a folder below
 * `<devd home>/tmp/session/`) is removed, so the repo command has the temp folder it has
 * outside a devd session. Any other `TMPDIR` stays. The input is not changed.
 */
export function repoCommandEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  const tmp = out.TMPDIR;
  if (tmp !== undefined && isSessionTemp(tmp, env)) delete out.TMPDIR;
  return out;
}

/** True when `dir` is a folder below the `session` folder of the devd temp root. */
function isSessionTemp(dir: string, env: Readonly<Record<string, string | undefined>>): boolean {
  if (!isAbsolute(dir)) return false;
  const root = join(devdHome(env), "tmp", "session");
  const rel = relative(root, dir);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
