import type { Clock } from "../core/clock.ts";
import type { Config } from "../core/config.ts";
import { httpTransport } from "./owner-http.ts";
import type { OwnerTransport } from "./owner-transport.ts";

/** The channel deps shared by the push and reply stages: a transport, or the HTTP one of the config. */
export type OwnerChannelDeps = {
  readonly config: Pick<Config, "owner_push">;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: Clock;
  /** Set: used as it is. Unset: the HTTP transport of `owner_push.transport_url`, else off. */
  readonly transport?: OwnerTransport | undefined;
  readonly fetch?: typeof fetch | undefined;
};

export type OwnerChannel =
  | { readonly state: "ok"; readonly transport: OwnerTransport }
  | { readonly state: "off" };

/** The transport of the deps: the given one, else the HTTP one of `owner_push.transport_url`, else off. */
export function ownerChannel(deps: OwnerChannelDeps): OwnerChannel {
  if (deps.transport !== undefined) return { state: "ok", transport: deps.transport };
  const url = deps.config.owner_push?.transport_url;
  if (url === undefined) return { state: "off" };
  return { state: "ok", transport: httpTransport(url, deps.fetch ?? fetch, deps.clock) };
}
