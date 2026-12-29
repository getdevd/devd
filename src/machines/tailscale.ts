import { z } from "zod";
import { type Config, HQ_MACHINE } from "../core/config.ts";
import { run } from "../core/run.ts";
import type { ProviderDeps } from "./provider.ts";

const TIMEOUT_MS = 20_000;
const ZERO_TIME = "0001-01-01T00:00:00Z";

export type KeyExpiryFinding =
  | { readonly kind: "expires"; readonly machine: string; readonly expiry: string }
  | { readonly kind: "no-peer"; readonly machine: string; readonly host: string }
  | { readonly kind: "unavailable"; readonly detail: string };

const Peer = z.looseObject({
  HostName: z.string().optional(),
  DNSName: z.string().optional(),
  TailscaleIPs: z.array(z.string()).optional(),
  KeyExpiry: z.string().nullable().optional(),
});
const Status = z.looseObject({ Peer: z.record(z.string(), Peer) });

/**
 * Warns about the machines with a provider whose tailscale node key can expire, which would
 * cut the machine off. Starts `tailscale status --json` once, and only when a machine needs it.
 */
export async function keyExpiryFindings(
  machines: NonNullable<Config["machines"]>,
  deps: ProviderDeps,
): Promise<KeyExpiryFinding[]> {
  const wanted = Object.entries(machines).filter(
    ([alias, m]) => alias !== HQ_MACHINE && m.provider !== undefined && m.ssh !== undefined,
  );
  if (wanted.length === 0) return [];
  const unavailable = (detail: string): KeyExpiryFinding[] => [{ kind: "unavailable", detail }];
  const res = await (deps.exec ?? run)(
    {
      cmd: "tailscale",
      args: ["status", "--json"],
      purpose: "read the tailscale node key expiry of the provider machines",
      timeoutMs: TIMEOUT_MS,
    },
    deps,
  );
  if (!res.ok) return unavailable(`could not start tailscale: ${res.error.kind}`);
  if (res.value.timedOut) return unavailable(`tailscale did not answer in ${TIMEOUT_MS} ms`);
  if (res.value.exitCode !== 0)
    return unavailable(`tailscale exited ${res.value.exitCode ?? "without a code"}`);
  let json: unknown;
  try {
    json = JSON.parse(res.value.stdout);
  } catch {
    return unavailable("tailscale status did not print JSON");
  }
  const parsed = Status.safeParse(json);
  if (!parsed.success) return unavailable("tailscale status lists no peers");
  const peers = Object.values(parsed.data.Peer);
  const findings: KeyExpiryFinding[] = [];
  for (const [machine, m] of wanted) {
    const host = m.ssh?.host ?? "";
    const want = host.toLowerCase();
    const peer = peers.find(
      (p) =>
        p.HostName?.toLowerCase() === want ||
        p.DNSName?.replace(/\.$/, "").toLowerCase() === want ||
        (p.TailscaleIPs ?? []).some((ip) => ip.toLowerCase() === want),
    );
    if (peer === undefined) findings.push({ kind: "no-peer", machine, host });
    else if (
      typeof peer.KeyExpiry === "string" &&
      peer.KeyExpiry !== "" &&
      peer.KeyExpiry !== ZERO_TIME
    )
      findings.push({ kind: "expires", machine, expiry: peer.KeyExpiry });
  }
  return findings;
}
