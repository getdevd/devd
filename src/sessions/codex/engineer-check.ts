import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import type { Result } from "../../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
} from "../../core/run.ts";
import { sessionBaseEnv } from "../runner.ts";
import { prepareCodexHooks, trustedCodexHooks } from "./hooks.ts";
import { CODEX_ENGINEER_PROFILE, codexPermissionSettings } from "./launch.ts";
import { codexLoggedIn } from "./login.ts";

const VERSION_TIMEOUT_MS = 15_000;

/** What a Codex Engineer check needs from the host and the folders of one launch. */
export type CodexEngineerCheck = {
  readonly platform: string;
  readonly home: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly network: boolean;
  readonly exec: (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;
  readonly clock: Clock;
  readonly logger: Logger;
  /** macOS: the permission settings of the launch, and a new folder outside its writable roots. */
  readonly macos?: { readonly settings: readonly string[]; readonly outside: string };
};

/** A failed check: the reason a Codex Engineer cannot launch, and what to do about it. */
export type CodexEngineerFailure = { readonly reason: string; readonly fix: string };

/** Why a finished command failed, or null when it exited 0. */
export function failure(res: Result<RunOutput, RunError>): string | null {
  if (!res.ok) return describeRunError(res.error);
  const out = res.value;
  if (out.timedOut) return "timed out";
  if (out.exitCode !== 0) return out.stderr.trim() || `exit code ${out.exitCode ?? out.signal}`;
  return null;
}

/**
 * The checks of the Codex login, the sandbox with the settings of the launch and the trust of
 * the devd hooks, in this order. A Codex Engineer start and `devd doctor` both run it. The
 * hooks are installed in the Codex home when it holds none.
 */
export async function checkCodexEngineer(
  c: CodexEngineerCheck,
): Promise<CodexEngineerFailure | null> {
  const { home, clock, logger } = c;
  if (!(await codexLoggedIn(home, c.env, { clock, logger }, c.exec)))
    return {
      reason: "Codex worker login is unavailable",
      fix: `run codex login with CODEX_HOME=${home}`,
    };
  const settings = c.macos?.settings ?? codexPermissionSettings(c.network);
  const inSandbox = (command: readonly string[]) =>
    c.exec(
      {
        cmd: "codex",
        args: ["sandbox", "-P", CODEX_ENGINEER_PROFILE, ...settings, "--", ...command],
        cwd: c.cwd,
        env: { ...sessionBaseEnv(c.env), CODEX_HOME: home },
        purpose: "session: check Codex worker sandbox",
        timeoutMs: VERSION_TIMEOUT_MS,
      },
      { clock, logger },
    );
  // `/bin/true` is `/usr/bin/true` on macOS; `/bin/sh` is on both systems.
  const probe = failure(await inSandbox(["/bin/sh", "-c", "true"]));
  if (probe !== null)
    return {
      reason: sandboxUnavailable(probe, c.macos !== undefined),
      fix: "allow user namespaces for the Codex binary, then run devd doctor again",
    };
  if (c.macos !== undefined) {
    const leak = await outsideWriteRefusal(inSandbox, c.macos.outside);
    if (leak !== null)
      return { reason: leak, fix: "update Codex: its sandbox does not hold the devd settings" };
  }
  const hooks = prepareCodexHooks(home);
  if (!hooks.ok)
    return {
      reason: hooks.error,
      fix: `use a dedicated Codex home that only devd writes: ${home}`,
    };
  return (await trustedCodexHooks(home, c.cwd, c.env, { clock, logger }, c.exec))
    ? null
    : {
        reason:
          "Codex has not confirmed trust for all devd worker hooks. Review the devd hooks in the worker's Codex home.",
        fix: `open codex with CODEX_HOME=${home} and trust the devd hooks`,
      };
}

/** On a Mac the refusal also carries the tail of what codex said, so the cause is visible. */
function sandboxUnavailable(said: string, withDetail: boolean): string {
  const base =
    "Codex workspace sandbox is unavailable; verify user namespaces for the worker's Codex binary";
  return withDetail ? `${base} (codex said: ${said.slice(-300)})` : base;
}

/** The sandbox must refuse a write into a folder outside its roots, and leave no file there. */
async function outsideWriteRefusal(
  inSandbox: (command: readonly string[]) => Promise<Result<RunOutput, RunError>>,
  outside: string,
): Promise<string | null> {
  const file = join(outside, "probe");
  try {
    const res = await inSandbox(["/bin/sh", "-c", 'echo x > "$0"', file]);
    if (!res.ok || res.value.timedOut) return "the Codex sandbox write probe could not run";
    return res.value.exitCode === 0 || existsSync(file)
      ? "the Codex sandbox lets a session write outside its folders"
      : null;
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}
