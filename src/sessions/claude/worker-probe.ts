import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import type { Result } from "../../core/result.ts";
import type { RunDeps, RunError, RunOutput, RunRequest } from "../../core/run.ts";
import { sessionBaseEnv } from "../runner.ts";
import { unitCommand } from "./launch.ts";

/** The agent CLI a session runs. */
const AGENT_CLI = "claude";

/** Commands a session needs on its PATH. */
const NEEDED: readonly string[] = ["devd", AGENT_CLI];

export type WorkerProbe =
  | { readonly kind: "ok" }
  /** Commands the unit did not find. */
  | { readonly kind: "missing"; readonly commands: readonly string[] }
  | { readonly kind: "failed"; readonly detail: string };

export type WorkerProbeDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly exec: (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;
  /** A fresh value for each run; names the unit. */
  readonly nonce: () => string;
};

const PROBE_TIMEOUT_MS = 30_000;

/** One `missing: <name>` line for each command not found; the exit code is non-zero if any is. */
const SCRIPT = `rc=0; ${NEEDED.map(
  (name) => `command -v ${name} >/dev/null || { echo "missing: ${name}"; rc=1; }`,
).join("; ")}; exit $rc`;

/**
 * Runs a transient user unit with the environment a session gets, and checks that `devd`
 * and the agent CLI are on its PATH. `--pipe` hands the unit's output back on stdout.
 */
export async function probeSessionPath(deps: WorkerProbeDeps): Promise<WorkerProbe> {
  const env = sessionBaseEnv(deps.env);
  const res = await deps.exec(
    {
      cmd: "systemd-run",
      args: [
        "--user",
        "--unit",
        `devd-doctor-${deps.nonce()}`,
        "--wait",
        "--collect",
        "--quiet",
        "--pipe",
        ...Object.keys(env).flatMap((name) => ["--setenv", name]),
        "--",
        ...unitCommand(["sh", "-c", SCRIPT]),
      ],
      env,
      purpose: "doctor: probe the session PATH",
      timeoutMs: PROBE_TIMEOUT_MS,
    },
    { clock: deps.clock, logger: deps.logger },
  );
  if (!res.ok) return { kind: "failed", detail: "systemd-run did not start" };
  if (res.value.timedOut) return { kind: "failed", detail: "the probe unit timed out" };
  if (res.value.exitCode === 0) return { kind: "ok" };
  const commands = res.value.stdout
    .split("\n")
    .filter((l) => l.startsWith("missing: "))
    .map((l) => l.slice("missing: ".length).trim());
  if (commands.length > 0) return { kind: "missing", commands };
  const why = res.value.stderr.trim() || res.value.stdout.trim();
  return { kind: "failed", detail: `exit ${res.value.exitCode}${why === "" ? "" : `: ${why}`}` };
}
