import type { ProviderConfig } from "../../src/core/config.ts";
import { err, ok, type Result } from "../../src/core/result.ts";
import type {
  MachineProvider,
  ObservedState,
  ProviderError,
  ProviderFactory,
} from "../../src/machines/provider.ts";

type ProviderCall = {
  readonly instance: string;
  readonly method: "start" | "stop" | "status" | "identity";
};

/** What the fake providers answer to `identity()` for an instance: fixed values. */
function fakeIdentity(instance: string): { id: string; probe: string[] } {
  return { id: `id-${instance}`, probe: ["fake-instance-id"] };
}

export type FakeProviders = {
  readonly factory: ProviderFactory;
  readonly calls: ProviderCall[];
  readonly built: ProviderConfig[];
};

/** A provider factory keyed by `config.instance`; each entry sets the `status()` result. */
export function fakeProviders(table: Record<string, ObservedState | ProviderError>): FakeProviders {
  const calls: ProviderCall[] = [];
  const built: ProviderConfig[] = [];
  const factory: ProviderFactory = (config) => {
    built.push(config);
    const answer = table[config.instance];
    const note = (method: ProviderCall["method"]) =>
      calls.push({ instance: config.instance, method });
    const provider: MachineProvider = {
      async start() {
        note("start");
        return ok(undefined);
      },
      async stop() {
        note("stop");
        return ok(undefined);
      },
      async status() {
        note("status");
        if (answer === undefined) throw new Error(`no fake answer for ${config.instance}`);
        return typeof answer === "string"
          ? ok({ state: answer, raw: answer.toUpperCase() })
          : err(answer);
      },
      async identity() {
        note("identity");
        return typeof answer === "object" ? err(answer) : ok(fakeIdentity(config.instance));
      },
    };
    return provider;
  };
  return { factory, calls, built };
}

export type ScriptedProvider = MachineProvider & { readonly calls: string[] };

/** A provider whose `status()` answers from a list (the last repeats) and whose `start()` is scripted. */
export function scriptedProvider(opts: {
  statuses: (ObservedState | ProviderError)[];
  startResult?: Result<void, ProviderError>;
  onStart?: (setStatuses: (s: (ObservedState | ProviderError)[]) => void) => void;
}): ScriptedProvider {
  let statuses = opts.statuses;
  let i = 0;
  const calls: string[] = [];
  return {
    calls,
    async start() {
      calls.push("start");
      opts.onStart?.((s) => {
        statuses = s;
        i = 0;
      });
      return opts.startResult ?? ok(undefined);
    },
    async stop() {
      calls.push("stop");
      return ok(undefined);
    },
    async identity() {
      calls.push("identity");
      return ok(fakeIdentity("scripted"));
    },
    async status() {
      calls.push("status");
      if (calls.filter((c) => c === "status").length > 100) {
        throw new Error("more than 100 status calls: the loop has no limit");
      }
      const a = statuses[Math.min(i, statuses.length - 1)];
      i += 1;
      if (a === undefined) throw new Error("no scripted status");
      return typeof a === "string" ? ok({ state: a, raw: a.toUpperCase() }) : err(a);
    },
  };
}
