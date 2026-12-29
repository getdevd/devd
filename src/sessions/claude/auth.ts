import { z } from "zod";
import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import { run } from "../../core/run.ts";
import { CREDENTIAL_VARIABLES } from "../runner.ts";

const AuthStatus = z.looseObject({ loggedIn: z.boolean(), authMethod: z.string().optional() });

/** The longest `claude --version` may take before claude counts as not installed. */
const VERSION_CHECK_MS = 10_000;

/**
 * Whether `claude` on PATH is a real CLI: `claude --version` exits 0 and prints a version.
 * A wrapper with no CLI behind it fails this.
 */
export async function claudeInstalled(
  env: Readonly<Record<string, string | undefined>>,
  deps: { readonly clock: Clock; readonly logger: Logger },
): Promise<boolean> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
  const res = await run(
    {
      cmd: "claude",
      args: ["--version"],
      purpose: "doctor: claude --version",
      timeoutMs: VERSION_CHECK_MS,
      env: clean,
    },
    deps,
  );
  return (
    res.ok && !res.value.timedOut && res.value.exitCode === 0 && /\d+\.\d+/.test(res.value.stdout)
  );
}

/**
 * Whether this machine has the owner's claude.ai login, from `claude auth status`. The
 * call gets no credential variable, so it reports the login a session would use. A token
 * or API key login does not count: sessions use only the claude.ai login.
 */
export async function claudeLoggedIn(
  env: Readonly<Record<string, string | undefined>>,
  deps: { readonly clock: Clock; readonly logger: Logger },
): Promise<boolean> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
  for (const name of CREDENTIAL_VARIABLES) delete clean[name];
  const res = await run(
    {
      cmd: "claude",
      args: ["auth", "status", "--json"],
      purpose: "doctor: claude auth status",
      timeoutMs: 30_000,
      env: clean,
    },
    deps,
  );
  if (!res.ok || res.value.timedOut) return false;
  try {
    const status = AuthStatus.safeParse(JSON.parse(res.value.stdout));
    return status.success && status.data.loggedIn && status.data.authMethod === "claude.ai";
  } catch {
    return false;
  }
}
