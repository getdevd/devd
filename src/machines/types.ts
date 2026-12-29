import type { Clock } from "../core/clock.ts";
import type { ProviderConfig } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { assertNever, type Result } from "../core/result.ts";
import type { RunDeps, RunError, RunOutput, RunRequest } from "../core/run.ts";

/** What the cloud says a machine is doing; any status but running or stopped is `changing`. */
export type ObservedState = "running" | "stopped" | "changing";

export type ProviderStatus = {
  readonly state: ObservedState;
  readonly raw: string;
  /** The address of the instance, when the read that gave the status showed it. */
  readonly ip?: string | null;
};

/** One read of the cloud states of all machines in a pass, kept for the pass. */
export type PassCloud = () => Promise<ReadonlyMap<string, ProviderStatus>>;

export type ProviderError =
  | { readonly kind: "spawn-failed"; readonly detail: string }
  | { readonly kind: "timeout"; readonly timeoutMs: number }
  | { readonly kind: "failed"; readonly exitCode: number | null; readonly detail: string }
  | { readonly kind: "bad-output"; readonly detail: string }
  | { readonly kind: "missing-permission"; readonly line: string };

export function describeProviderError(error: ProviderError): string {
  switch (error.kind) {
    case "spawn-failed":
      return `could not start the cloud command: ${error.detail}`;
    case "timeout":
      return `the cloud command did not finish in ${error.timeoutMs} ms`;
    case "failed":
      return `the cloud command failed (exit ${error.exitCode ?? "none"}): ${error.detail}`;
    case "bad-output":
      return `the cloud command printed output devd cannot read: ${error.detail}`;
    case "missing-permission":
      return error.line;
    default:
      return assertNever(error);
  }
}

/** The cloud's unique id of an instance, and the command that prints it on that machine. */
export type ProviderIdentity = { readonly id: string; readonly probe: string[] };

/** One machine in a cloud. Built per machine from its `provider` block. */
export interface MachineProvider {
  start(): Promise<Result<void, ProviderError>>;
  stop(): Promise<Result<void, ProviderError>>;
  status(): Promise<Result<ProviderStatus, ProviderError>>;
  /** Who the cloud says the instance is, so a caller can check that a host is that instance. */
  identity(): Promise<Result<ProviderIdentity, ProviderError>>;
}

export type ProviderDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly exec?:
    | ((req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>)
    | undefined;
};

export type ProviderFactory = ((config: ProviderConfig, deps: ProviderDeps) => MachineProvider) & {
  /**
   * The status of many machines with few cloud calls, in the order of `configs`. An
   * `undefined` entry means the caller asks that machine's own `status()`.
   */
  readonly statuses?: (
    configs: readonly ProviderConfig[],
    deps: ProviderDeps,
  ) => Promise<(ProviderStatus | undefined)[]>;
};
