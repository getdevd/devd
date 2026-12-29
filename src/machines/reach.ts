import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { type Config, HQ_MACHINE } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import type { Result } from "../core/result.ts";
import { type RunDeps, type RunError, type RunOutput, type RunRequest, run } from "../core/run.ts";
import {
  CLOUD_CACHE_MS,
  MACHINE_CHECK_MS,
  type Reach,
  type Reading,
} from "../sessions/machine-reach.ts";
import type { PassCloud } from "./types.ts";

export type ReachDeps = {
  readonly machines: NonNullable<Config["machines"]>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
  /** A file that keeps the gcloud answers between commands; absent keeps them in memory only. */
  readonly cacheFile?: string | undefined;
  /** The cloud states that the pass read once; a machine it holds is not described again. */
  readonly listed?: PassCloud | undefined;
};

type Cached = { readonly at: number; readonly state: Reading["state"]; readonly ip: string | null };

const CacheFile = z.record(
  z.string(),
  z.object({
    at: z.number(),
    state: z.enum(["running", "stopped", "changing"]),
    ip: z.string().nullable(),
  }),
);

const Peer = z.looseObject({
  HostName: z.string().optional(),
  DNSName: z.string().optional(),
  TailscaleIPs: z.array(z.string()).optional(),
  Online: z.boolean().optional(),
  Active: z.boolean().optional(),
});
const TailscaleStatus = z.looseObject({ Peer: z.record(z.string(), Peer).optional() });

const Described = z.looseObject({
  status: z.string(),
  networkInterfaces: z
    .array(
      z.looseObject({
        networkIP: z.string().optional(),
        accessConfigs: z.array(z.looseObject({ natIP: z.string().optional() })).optional(),
      }),
    )
    .optional(),
});

function stateOf(raw: string): Reading["state"] {
  if (raw === "RUNNING") return "running";
  if (raw === "TERMINATED") return "stopped";
  return "changing";
}

/** The peers that tailscale reports active, or null when `tailscale status` gave no usable answer. */
async function activePeers(deps: ReachDeps): Promise<z.infer<typeof Peer>[] | null> {
  try {
    const res = await (deps.exec ?? run)(
      {
        cmd: "tailscale",
        args: ["status", "--json"],
        purpose: "read which machines tailscale reports active",
        timeoutMs: MACHINE_CHECK_MS,
      },
      deps,
    );
    if (!res.ok || res.value.timedOut || res.value.exitCode !== 0) return null;
    const parsed = TailscaleStatus.safeParse(JSON.parse(res.value.stdout));
    if (!parsed.success) return null;
    return Object.values(parsed.data.Peer ?? {}).filter(
      (p) => p.Online === true || p.Active === true,
    );
  } catch {
    return null;
  }
}

function loadCache(file: string | undefined): Map<string, Cached> {
  if (file === undefined) return new Map();
  try {
    const parsed = CacheFile.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return new Map(parsed.success ? Object.entries(parsed.data) : []);
  } catch {
    return new Map();
  }
}

/**
 * Reads a machine's power state and IP without ssh. A node that tailscale reports active
 * is running and needs no gcloud call. Any other node with a provider is described by
 * gcloud, and a good answer is kept for 300 s. A failed call is never kept.
 */
export function createReach(deps: ReachDeps): Reach {
  const cache = loadCache(deps.cacheFile);
  const persist = () => {
    if (deps.cacheFile === undefined) return;
    try {
      writeFileSync(deps.cacheFile, JSON.stringify(Object.fromEntries(cache)));
    } catch {
      // The cache only saves calls; a file that cannot be written costs nothing else.
    }
  };

  /** A kept answer, else the reading from the pass's one list read (kept the same way); else null. */
  async function kept(alias: string): Promise<Reading | null> {
    const hit = cache.get(alias);
    if (hit !== undefined && deps.clock.now() - hit.at < CLOUD_CACHE_MS)
      return { state: hit.state, ip: hit.ip, source: "cloud" };
    const listed = (await deps.listed?.())?.get(alias);
    if (listed?.ip === undefined) return null;
    cache.set(alias, { at: deps.clock.now(), state: listed.state, ip: listed.ip });
    persist();
    return { state: listed.state, ip: listed.ip, source: "cloud" };
  }

  async function describe(alias: string): Promise<Reading> {
    const provider = deps.machines[alias]?.provider;
    if (provider === undefined) return { state: "unknown", ip: null, source: "none" };
    const known = await kept(alias);
    if (known !== null) return known;
    try {
      const res = await (deps.exec ?? run)(
        {
          cmd: "gcloud",
          args: [
            "compute",
            "instances",
            "describe",
            provider.instance,
            "--project",
            provider.project,
            "--zone",
            provider.zone,
            "--account",
            provider.account,
            "--format",
            "json",
          ],
          purpose: `read the GCE instance ${provider.instance}`,
          timeoutMs: MACHINE_CHECK_MS,
        },
        deps,
      );
      if (!res.ok || res.value.timedOut || res.value.exitCode !== 0)
        return { state: "unknown", ip: null, source: "none" };
      const parsed = Described.safeParse(JSON.parse(res.value.stdout));
      if (!parsed.success) return { state: "unknown", ip: null, source: "none" };
      const nic = parsed.data.networkInterfaces?.[0];
      const ip = nic?.accessConfigs?.[0]?.natIP ?? nic?.networkIP ?? null;
      const state = stateOf(parsed.data.status);
      cache.set(alias, { at: deps.clock.now(), state, ip });
      persist();
      return { state, ip, source: "cloud" };
    } catch {
      return { state: "unknown", ip: null, source: "none" };
    }
  }

  return {
    begin() {
      // Tailscale only saves cloud calls, so a pass with no tailscale node skips it.
      const wanted = Object.entries(deps.machines).some(
        ([alias, m]) =>
          alias !== HQ_MACHINE && m.ssh !== undefined && m.provider?.tailscale === true,
      );
      const peers = wanted ? activePeers(deps) : Promise.resolve(null);
      return {
        async read(alias) {
          const m = deps.machines[alias];
          const host = m?.ssh?.host.toLowerCase();
          const active = await peers;
          const peer =
            host === undefined
              ? undefined
              : active?.find(
                  (p) =>
                    p.HostName?.toLowerCase() === host ||
                    p.DNSName?.replace(/\.$/, "").toLowerCase() === host ||
                    (p.TailscaleIPs ?? []).some((ip) => ip.toLowerCase() === host),
                );
          if (peer !== undefined)
            return { state: "running", ip: peer.TailscaleIPs?.[0] ?? null, source: "tailscale" };
          return describe(alias);
        },
      };
    },
  };
}
