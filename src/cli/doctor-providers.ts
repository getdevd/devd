import { join } from "node:path";
import { type Config, HQ_MACHINE } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { Store } from "../core/store.ts";
import { describeProviderError, type ObservedState, providerFor } from "../machines/provider.ts";
import { readPowerRecords } from "../machines/records.ts";
import { type KeyExpiryFinding, keyExpiryFindings } from "../machines/tailscale.ts";
import type { CliDeps } from "./deps.ts";

/** What the cloud says about one machine, and what devd last recorded for it. */
export type ProviderCheck = {
  readonly ok: boolean;
  readonly state: ObservedState | null;
  readonly recorded: string | null;
  readonly result: string;
  readonly fix: string | null;
};

/** The machines doctor asks the cloud about: not `hq`, and with a `provider` block. */
function providerAliases(machines: NonNullable<Config["machines"]>): string[] {
  return Object.keys(machines).filter(
    (alias) => alias !== HQ_MACHINE && machines[alias]?.provider !== undefined,
  );
}

/** The machines the idle sweep never stops: not `hq`, and with no `provider` block. */
export function noProviderAliases(machines: NonNullable<Config["machines"]>): string[] {
  return Object.keys(machines).filter(
    (alias) => alias !== HQ_MACHINE && machines[alias]?.provider === undefined,
  );
}

/** The machines whose provider block sets `tailscale`: the only ones doctor asks tailscale about. */
function tailscaleMachines(
  machines: NonNullable<Config["machines"]>,
): NonNullable<Config["machines"]> {
  return Object.fromEntries(
    Object.entries(machines).filter(([, m]) => m.provider?.tailscale === true),
  );
}

async function providerReports(
  machines: NonNullable<Config["machines"]>,
  aliases: readonly string[],
  recorded: ReadonlyMap<string, string>,
  deps: CliDeps,
  logger: Logger,
): Promise<Record<string, ProviderCheck>> {
  const make = deps.providers ?? providerFor;
  const checks = await Promise.all(
    aliases.map(async (alias): Promise<ProviderCheck> => {
      const config = machines[alias]?.provider;
      if (config === undefined) throw new Error(`no provider for ${alias}`);
      const rec = recorded.get(alias) ?? null;
      const res = await make(config, { clock: deps.clock, logger, exec: deps.exec }).status();
      if (!res.ok) {
        const spawn = res.error.kind === "spawn-failed";
        return {
          ok: false,
          state: null,
          recorded: rec,
          result: describeProviderError(res.error),
          fix: spawn
            ? "install gcloud"
            : "check that gcloud works for this account, project and zone",
        };
      }
      return {
        ok: true,
        state: res.value.state,
        recorded: rec,
        result: `${res.value.state} (recorded: ${rec ?? "none"})`,
        fix: null,
      };
    }),
  );
  const out: Record<string, ProviderCheck> = {};
  for (const [i, alias] of aliases.entries()) {
    const check = checks[i];
    if (check !== undefined) out[alias] = check;
  }
  return out;
}

export type ProviderPart = {
  /** Machines recorded stopped: doctor does not probe them. */
  readonly skipped: ReadonlySet<string>;
  /** Printed as a line when the recorded power states could not be read. */
  readonly note: string | null;
  /** The cloud state and key expiry of the machines with a `provider`; empty with none. */
  readonly checks: () => Promise<{
    providers?: Record<string, ProviderCheck>;
    key_expiry?: KeyExpiryFinding[];
  }>;
};

/** Reads the power records and prepares the provider checks; opens nothing without a provider. */
export function providerPart(
  config: Config,
  deps: CliDeps,
  home: string,
  logger: Logger,
): ProviderPart {
  const machines = config.machines ?? {};
  const aliases = providerAliases(machines);
  if (aliases.length === 0) return { skipped: new Set(), note: null, checks: async () => ({}) };
  const dbPath = config.db_path ?? join(home, "devd.db");
  const read = readPowerRecords(() => Store.openAt(dbPath, config, deps.clock));
  const recorded = new Map(read.records.map((r) => [r.machine, r.state]));
  return {
    skipped: new Set(aliases.filter((a) => recorded.get(a) === "stopped")),
    note: read.note,
    checks: async () => {
      const [providers, key_expiry] = await Promise.all([
        providerReports(machines, aliases, recorded, deps, logger),
        keyExpiryFindings(tailscaleMachines(machines), {
          clock: deps.clock,
          logger,
          exec: deps.exec,
        }),
      ]);
      return { providers, key_expiry };
    },
  };
}
