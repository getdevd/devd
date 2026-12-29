import { z } from "zod";
import type { ProviderConfig } from "../core/config.ts";
import { err, ok, type Result } from "../core/result.ts";
import { run } from "../core/run.ts";
import type {
  MachineProvider,
  ObservedState,
  ProviderDeps,
  ProviderError,
  ProviderIdentity,
  ProviderStatus,
} from "./types.ts";

const TIMEOUT_MS = 120_000;
const DETAIL_CHARS = 200;

const DENIED = /PERMISSION_DENIED|\b403\b/;
/** The permission, quoted or not; the command name `gcloud.compute.instances.start` does not count. */
const START_PERMISSION = /(?<![\w.])compute\.instances\.start(?![\w.])/;

const Described = z.looseObject({ status: z.string() });
const DescribedId = z.looseObject({ id: z.string().min(1) });

/** The command that prints the instance id on a GCE machine. */
const METADATA_PROBE = [
  "curl",
  "-sf",
  "-H",
  "Metadata-Flavor: Google",
  "http://metadata.google.internal/computeMetadata/v1/instance/id",
];

function observed(raw: string): ObservedState {
  if (raw === "RUNNING") return "running";
  if (raw === "TERMINATED") return "stopped";
  return "changing";
}

function isStartDenied(stderr: string): boolean {
  return DENIED.test(stderr) && START_PERMISSION.test(stderr);
}

const STDERR_PROJECT = /projects\/([\w.:-]+)\//;
const STDERR_ACCOUNT = /[\w.+-]+@[\w.-]+\.iam\.gserviceaccount\.com/;

/** A name from the config, else the first group of `pattern` in stderr, else `<unknown>`. */
function nameOf(configured: string | undefined, stderr: string, pattern: RegExp): string {
  if (configured !== undefined && configured !== "") return configured;
  return stderr.match(pattern)?.[1] ?? stderr.match(pattern)?.[0] ?? "<unknown>";
}

/** The line that tells the EM which grant a start needs; the owner makes the grant. */
function missingPermissionLine(config: Partial<ProviderConfig>, stderr: string): string {
  const account = nameOf(config.account, stderr, STDERR_ACCOUNT);
  const project = nameOf(config.project, stderr, STDERR_PROJECT);
  return `missing permission compute.instances.start for ${account}; the owner grants role roles/compute.instanceAdmin.v1 on project ${project}`;
}

function failure(
  config: Partial<ProviderConfig>,
  verb: string,
  out: { exitCode: number | null; stderr: string },
): Result<never, ProviderError> {
  const { stderr } = out;
  if (verb === "start" && isStartDenied(stderr))
    return err({ kind: "missing-permission", line: missingPermissionLine(config, stderr) });
  const detail = stderr.trim().slice(0, DETAIL_CHARS);
  return err({
    kind: "failed",
    exitCode: out.exitCode,
    detail: detail === "" ? "no output" : detail,
  });
}

const Listed = z.array(
  z.looseObject({
    name: z.string(),
    status: z.string(),
    networkInterfaces: z
      .array(
        z.looseObject({
          networkIP: z.string().optional(),
          accessConfigs: z.array(z.looseObject({ natIP: z.string().optional() })).optional(),
        }),
      )
      .optional(),
  }),
);

/** The machines that share one `gcloud compute instances list` call. */
const groupKey = (c: ProviderConfig): string => JSON.stringify([c.project, c.zone, c.account]);

/** The statuses of one group from one list call; null when the call or its output fails. */
async function listGroup(
  group: readonly ProviderConfig[],
  deps: ProviderDeps,
): Promise<Map<string, ProviderStatus> | null> {
  const first = group[0];
  if (first === undefined) return null;
  const names = [...new Set(group.map((c) => c.instance))];
  const exec = deps.exec ?? run;
  const res = await exec(
    {
      cmd: "gcloud",
      args: [
        "compute",
        "instances",
        "list",
        "--project",
        first.project,
        "--zones",
        first.zone,
        "--account",
        first.account,
        "--filter",
        `name=(${names.join(" ")})`,
        "--format",
        "json",
      ],
      purpose: `list the GCE instances ${names.join(", ")}`,
      timeoutMs: TIMEOUT_MS,
    },
    deps,
  );
  if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.value.stdout);
  } catch {
    return null;
  }
  const listed = Listed.safeParse(parsed);
  if (!listed.success) return null;
  const found = new Map<string, ProviderStatus>();
  for (const i of listed.data) {
    const nic = i.networkInterfaces?.[0];
    const ip = nic?.accessConfigs?.[0]?.natIP ?? nic?.networkIP ?? null;
    found.set(i.name, { state: observed(i.status), raw: i.status, ip });
  }
  return found;
}

/**
 * The status of each machine from one `gcloud compute instances list` call per project, zone
 * and account, in the order of `configs`. A machine left out of its list, or whose list
 * call failed, is `undefined`: its caller asks its own `status()`.
 */
export async function gceStatuses(
  configs: readonly ProviderConfig[],
  deps: ProviderDeps,
): Promise<(ProviderStatus | undefined)[]> {
  const groups = new Map<string, ProviderConfig[]>();
  for (const c of configs) groups.set(groupKey(c), [...(groups.get(groupKey(c)) ?? []), c]);
  const lists = new Map<string, Map<string, ProviderStatus> | null>();
  await Promise.all(
    [...groups].map(async ([key, group]) => lists.set(key, await listGroup(group, deps))),
  );
  return configs.map((c) => lists.get(groupKey(c))?.get(c.instance));
}

/** A Compute Engine instance, driven by `gcloud`. This is the only place that starts it. */
export function gceProvider(config: ProviderConfig, deps: ProviderDeps): MachineProvider {
  const exec = deps.exec ?? run;

  async function gcloud(
    verb: "describe" | "start" | "stop",
  ): Promise<Result<string, ProviderError>> {
    const res = await exec(
      {
        cmd: "gcloud",
        args: [
          "compute",
          "instances",
          verb,
          config.instance,
          "--project",
          config.project,
          "--zone",
          config.zone,
          "--account",
          config.account,
          "--format",
          "json",
        ],
        purpose: `${verb} the GCE instance ${config.instance}`,
        timeoutMs: TIMEOUT_MS,
      },
      deps,
    );
    if (!res.ok)
      return err({
        kind: "spawn-failed",
        detail: res.error.kind === "spawn-failed" ? res.error.detail : res.error.kind,
      });
    if (res.value.timedOut) return err({ kind: "timeout", timeoutMs: TIMEOUT_MS });
    if (res.value.exitCode !== 0) return failure(config, verb, res.value);
    return ok(res.value.stdout);
  }

  const act = async (verb: "start" | "stop"): Promise<Result<void, ProviderError>> => {
    const res = await gcloud(verb);
    return res.ok ? ok(undefined) : res;
  };

  async function described(): Promise<Result<unknown, ProviderError>> {
    const res = await gcloud("describe");
    if (!res.ok) return res;
    try {
      return ok(JSON.parse(res.value));
    } catch {
      return err({ kind: "bad-output", detail: "the output is not JSON" });
    }
  }

  return {
    start: () => act("start"),
    stop: () => act("stop"),
    async status(): Promise<Result<ProviderStatus, ProviderError>> {
      const res = await described();
      if (!res.ok) return res;
      const parsed = Described.safeParse(res.value);
      if (!parsed.success) return err({ kind: "bad-output", detail: "no status field" });
      return ok({ state: observed(parsed.data.status), raw: parsed.data.status });
    },
    async identity(): Promise<Result<ProviderIdentity, ProviderError>> {
      const res = await described();
      if (!res.ok) return res;
      const parsed = DescribedId.safeParse(res.value);
      if (!parsed.success) return err({ kind: "bad-output", detail: "no id field" });
      return ok({ id: parsed.data.id, probe: METADATA_PROBE });
    },
  };
}

const ProjectListed = z.array(
  z.looseObject({
    name: z.string(),
    status: z.string(),
    zone: z.string(),
    machineType: z.string(),
    labels: z.record(z.string(), z.string()).optional(),
  }),
);

/** One instance of a cloud project, as `gcloud compute instances list` prints it. */
export type ProjectInstance = {
  readonly name: string;
  readonly status: string;
  /** The zone name, without its URL. */
  readonly zone: string;
  /** The machine type name, without its URL. */
  readonly machineType: string;
  readonly labels: Readonly<Record<string, string>>;
};

const lastSegment = (url: string): string => url.slice(url.lastIndexOf("/") + 1);

/**
 * Every instance of `project` in every zone, from one `gcloud compute instances list` call
 * with no name filter and no zone flag. A failed call, a timeout or
 * output that is not the expected JSON is an `err` that names the failure.
 */
export async function listProjectInstances(
  project: string,
  account: string,
  deps: ProviderDeps,
): Promise<Result<ProjectInstance[], ProviderError>> {
  const exec = deps.exec ?? run;
  const res = await exec(
    {
      cmd: "gcloud",
      args: [
        "compute",
        "instances",
        "list",
        "--project",
        project,
        "--account",
        account,
        "--format",
        "json",
      ],
      purpose: `list every GCE instance of project ${project}`,
      timeoutMs: TIMEOUT_MS,
    },
    deps,
  );
  if (!res.ok)
    return err({
      kind: "spawn-failed",
      detail: res.error.kind === "spawn-failed" ? res.error.detail : res.error.kind,
    });
  if (res.value.timedOut) return err({ kind: "timeout", timeoutMs: TIMEOUT_MS });
  if (res.value.exitCode !== 0)
    return err({
      kind: "failed",
      exitCode: res.value.exitCode,
      detail: res.value.stderr.trim().slice(0, DETAIL_CHARS) || "no output",
    });
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.value.stdout);
  } catch {
    return err({ kind: "bad-output", detail: "the output is not JSON" });
  }
  const listed = ProjectListed.safeParse(parsed);
  if (!listed.success) return err({ kind: "bad-output", detail: "no name, zone or status field" });
  return ok(
    listed.data.map((i) => ({
      name: i.name,
      status: i.status,
      zone: lastSegment(i.zone),
      machineType: lastSegment(i.machineType),
      labels: i.labels ?? {},
    })),
  );
}

/**
 * Stops one instance of a cloud project with `gcloud compute instances stop`. It never deletes.
 * A failed call, a timeout or a spawn failure is an `err` that names the failure.
 */
export async function stopProjectInstance(
  project: string,
  account: string,
  zone: string,
  name: string,
  deps: ProviderDeps,
): Promise<Result<void, ProviderError>> {
  const exec = deps.exec ?? run;
  const res = await exec(
    {
      cmd: "gcloud",
      args: [
        "compute",
        "instances",
        "stop",
        name,
        "--project",
        project,
        "--zone",
        zone,
        "--account",
        account,
        "--format",
        "json",
      ],
      purpose: `stop the GCE instance ${name}`,
      timeoutMs: TIMEOUT_MS,
    },
    deps,
  );
  if (!res.ok)
    return err({
      kind: "spawn-failed",
      detail: res.error.kind === "spawn-failed" ? res.error.detail : res.error.kind,
    });
  if (res.value.timedOut) return err({ kind: "timeout", timeoutMs: TIMEOUT_MS });
  if (res.value.exitCode !== 0)
    return err({
      kind: "failed",
      exitCode: res.value.exitCode,
      detail: res.value.stderr.trim().slice(0, DETAIL_CHARS) || "no output",
    });
  return ok(undefined);
}
