import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import type { Logger } from "../core/log.ts";
import { describeRunError, run } from "../core/run.ts";

/** What a describe call needs from its caller: the clock and the environment gcloud runs in. */
export type DescribeDeps = {
  readonly clock: Clock;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
};

export type InstanceScope = {
  project?: string;
  zone?: string;
  account?: string;
  configuration?: string;
};

type InstanceDisk = {
  readonly name: string;
  readonly boot: boolean;
  readonly autoDelete: boolean;
};

export type InstanceDescription =
  | { ok: true; disks: readonly InstanceDisk[] }
  | { ok: false; error: string };

/** How long `gcloud compute instances describe` may run. */
const DESCRIBE_TIMEOUT_MS = 30_000;

const Described = z.object({
  disks: z.array(
    z.object({
      source: z.string(),
      boot: z.boolean().optional(),
      autoDelete: z.boolean().optional(),
    }),
  ),
});

const UNREADABLE = "gcloud describe returned unreadable output";

type Disks = readonly InstanceDisk[];

/** The `--key=value` flags for the scope keys that are set. */
function scopeFlags(scope: InstanceScope) {
  const keys = ["project", "zone", "account", "configuration"] satisfies (keyof typeof scope)[];
  return keys.flatMap((key) => {
    const value = scope[key];
    return value === undefined ? [] : [`--${key}=${value}`];
  });
}

/** The environment as `run` wants it: no unset variables. */
function definedEnv(env: DescribeDeps["env"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}

/** The disks in gcloud's JSON output, or null when it is not an instance with a disks array. */
function parseDisks(stdout: string): Disks | null {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = Described.safeParse(json);
  if (!parsed.success) return null;
  return parsed.data.disks.map((d) => ({
    name: d.source.split("/").at(-1) ?? d.source,
    boot: d.boot ?? false,
    autoDelete: d.autoDelete ?? false,
  }));
}

/**
 * Describes a GCE instance with a real `gcloud compute instances describe`. The command
 * runs without a shell and with the caller's environment, so the same gcloud defaults
 * apply. `timeoutMs` is for tests.
 */
export async function describeInstance(
  name: string,
  scope: InstanceScope,
  deps: DescribeDeps,
  timeoutMs = DESCRIBE_TIMEOUT_MS,
): Promise<InstanceDescription> {
  const res = await run(
    {
      cmd: "gcloud",
      args: ["compute", "instances", "describe", name, "--format=json", ...scopeFlags(scope)],
      purpose: "hook: describe instance",
      timeoutMs,
      env: definedEnv(deps.env),
    },
    { clock: deps.clock, logger: deps.logger },
  );
  if (!res.ok)
    return { ok: false, error: `gcloud describe failed: ${describeRunError(res.error)}` };
  const { exitCode, stderr, stdout, timedOut } = res.value;
  if (timedOut || exitCode !== 0) {
    const line = stderr.trim().split("\n")[0] ?? "";
    const why = line !== "" ? line : `exit code ${exitCode ?? "none"}`;
    return { ok: false, error: `gcloud describe failed: ${why}` };
  }
  const disks = parseDisks(stdout);
  return disks === null ? { ok: false, error: UNREADABLE } : { ok: true, disks };
}
