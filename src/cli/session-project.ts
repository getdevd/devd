import { join } from "node:path";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import type { CliDeps } from "./deps.ts";

/** The same caller identity used by the HQ handoff, including detached calls. */
export function projectCallerId(env: CliDeps["env"]): string | undefined {
  return env.DEVD_SESSION_ID || env.DEVD_HANDOFF_SESSION_ID || undefined;
}

/** Normalize detached identity exactly as the HQ transport does. */
export function callerEnv(env: CliDeps["env"]): CliDeps["env"] {
  const id = projectCallerId(env);
  return id === undefined ? env : { ...env, DEVD_SESSION_ID: id };
}

/** A detached identity must authenticate before it can inherit a session role. */
export function handoffRefusal(store: Store, env: CliDeps["env"]): string | null {
  if (env.DEVD_SESSION_ID || !env.DEVD_HANDOFF_SESSION_ID) return null;
  const caller = callerOf(callerEnv(env), store);
  return caller.ok ? null : caller.error;
}

/** Select a project without inventing a fallback; each command retains its own fallback. */
export function sessionProject(
  config: Config,
  home: string,
  deps: Pick<CliDeps, "env" | "clock">,
  explicit?: string,
): { project?: string; error?: string } {
  if (explicit !== undefined) {
    return Object.hasOwn(config.projects ?? {}, explicit)
      ? { project: explicit }
      : { error: `no project named "${explicit}" in the config` };
  }
  const id = projectCallerId(deps.env);
  if (id === undefined) return {};
  const opened = Store.openIn(home, config, deps.clock);
  if (!opened.ok) return { error: describeStoreError(opened.error) };
  try {
    const row = opened.value.getSession(id);
    if (row === null) return { error: `DEVD_SESSION_ID ${id} is not a known session` };
    if (row.project === null) return {};
    return Object.hasOwn(config.projects ?? {}, row.project)
      ? { project: row.project }
      : { error: `no project named "${row.project}" in the config` };
  } finally {
    opened.value.close();
  }
}

/** Add the session project before a command's own flag validation. */
export function withSessionProject(
  args: readonly string[],
  deps: CliDeps,
): { args: readonly string[]; error?: string } {
  if (args.some((a) => a === "--project" || a.startsWith("--project="))) return { args };
  if (projectCallerId(deps.env) === undefined) return { args };
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return { args, error: describeConfigError(config.error) };
  const found = sessionProject(config.value, home, deps);
  if (found.error !== undefined) return { args, error: found.error };
  return { args: found.project === undefined ? args : [...args, "--project", found.project] };
}

/**
 * True when the store says the caller is a verifier session: the session secret matches and
 * the row has `verifier: true`. `DEVD_VERIFIER` and `DEVD_ROLE` in the env prove nothing.
 */
export function isVerifierCaller(config: Config, deps: CliDeps, home: string): boolean {
  if ((deps.env.DEVD_SESSION_ID ?? "") === "") return false;
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) return false;
  try {
    const caller = callerOf(deps.env, store.value);
    if (!caller.ok || caller.value.kind !== "session") return false;
    return store.value.getSession(caller.value.from)?.verifier === true;
  } finally {
    store.value.close();
  }
}
