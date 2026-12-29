/** What a refresh needs to know about a machine before it calls it over ssh. */

/** How long one machine check may take, tailscale and the cloud read together. */
export const MACHINE_CHECK_MS = 5_000;

/** How long a cloud answer for a machine is kept. */
export const CLOUD_CACHE_MS = 300_000;

/** What is known about a machine before any ssh call. `unknown` means no source could say. */
export type Reading = {
  readonly state: "running" | "stopped" | "changing" | "unknown";
  readonly ip: string | null;
  readonly source: "tailscale" | "cloud" | "none";
};

/** One refresh's view of the machines. Its tailscale read is already running. */
type ReachPass = { read(alias: string): Promise<Reading> };

export type Reach = { begin(): ReachPass };
