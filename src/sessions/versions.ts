import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION, versionOfOutput } from "../core/version.ts";
import { compareVersions } from "../machines/sync.ts";
import type { MachineDeps, VersionProbe } from "./machine.ts";
import { sessionBaseEnv } from "./runner.ts";

/** One thing that stops a spawn; `fix` names the file or command to create. */
export type PreflightFailure = {
  readonly check: string;
  readonly detail: string;
  readonly fix: string;
  /** Set when the devd on PATH is a higher version than the running devd. */
  readonly newer?: { readonly installed: string; readonly running: string };
};

/** The fixed start of a refusal line that says devd was updated: a wait, not a failure. */
export const DEVD_UPDATED_REFUSAL = "devd spawn: refused, nothing was created: devd was updated:";

/** The first line of a refusal for a devd update, naming both versions. */
export function devdUpdatedLine(installed: string, running: string): string {
  return `${DEVD_UPDATED_REFUSAL} the devd on PATH is ${installed}, the running devd is ${running}`;
}

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * Compares `bun --version`, as the session will see it, with `.bun-version` at the repo
 * root. A repo with no `.bun-version` has no check.
 */
export async function bunVersionFailures(
  root: string,
  deps: MachineDeps,
): Promise<PreflightFailure[]> {
  const file = join(root, ".bun-version");
  if (!existsSync(file)) return [];
  const wanted = readFileSync(file, "utf8").trim().replace(/^v/, "");
  const fix = `curl -fsSL https://bun.sh/install | bash -s "bun-v${wanted}"`;
  const probe = await deps.probe.bunVersion(sessionBaseEnv(deps.env), deps);
  const got = probe.exitCode === 0 ? probe.output.trim() : null;
  if (got === wanted) return [];
  const seen = got ?? `no version (${probeText(probe)})`;
  return [
    {
      check: "bun-version",
      detail: `bun is ${seen} in a session, but ${file} pins ${wanted}`,
      fix,
    },
  ];
}

function probeText(probe: VersionProbe): string {
  const exit = probe.exitCode === null ? "did not run" : `exit ${probe.exitCode}`;
  return `${exit}: ${probe.output || "no output"}`;
}

/**
 * Compares `devd --version` as `detach` runs it (the devd on the session PATH) with the
 * running binary. `detach` runs that devd on Linux (systemd-run) and on macOS (a detached spawn).
 */
export async function devdBinaryFailures(deps: MachineDeps): Promise<PreflightFailure[]> {
  const running = deps.version ?? VERSION;
  const probe = await deps.probe.devdVersion(sessionBaseEnv(deps.env), deps);
  const out = probe.exitCode === 0 ? versionOfOutput(probe.output) : probe.output.trim();
  if (probe.exitCode === 0 && SEMVER.test(out) && out === running) return [];
  const newer =
    probe.exitCode === 0 &&
    SEMVER.test(out) &&
    SEMVER.test(running) &&
    (compareVersions(out, running) ?? -1) > 0
      ? { installed: out, running }
      : undefined;
  const seen = probe.exitCode === 0 && SEMVER.test(out) ? `is ${out}` : `gave: ${probeText(probe)}`;
  return [
    {
      check: "devd-binary",
      detail: `devd on the session PATH ${seen}, but the running devd is ${running}: a detached call runs the one on PATH`,
      fix: `scripts/install.sh ${running}`,
      ...(newer === undefined ? {} : { newer }),
    },
  ];
}
