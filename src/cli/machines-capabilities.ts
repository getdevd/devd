import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, HQ_MACHINE, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { CAPABILITY_EVENT, recordOf } from "../machines/capabilities.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const Flags = z.strictObject({ json: z.boolean().optional() });

/** `devd machines capabilities [--json]`: the newest stored answer of each machine. */
export function machinesCommand(args: readonly string[], deps: CliDeps): number {
  if (args[0] !== "capabilities") {
    deps.err('devd machines: expected "capabilities [--json]"\n');
    return EXIT_USAGE;
  }
  const flags = parseFlags(args.slice(1), { json: { type: "boolean" } }, Flags);
  if (!flags.ok) {
    deps.err(`devd machines capabilities: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd machines capabilities: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const machines = [
      HQ_MACHINE,
      ...Object.keys(config.value.machines ?? {})
        .filter((m) => m !== HQ_MACHINE)
        .sort(),
    ];
    const listed = machines.flatMap((machine) => {
      const e = store.value.eventWhere(CAPABILITY_EVENT, { machine }, "newest");
      if (e === null) return [];
      const { values, projects } = recordOf(e.data);
      return [{ machine, at: e.at, event: e.id, values, projects }];
    });
    if (flags.value.json === true) {
      deps.out(`${JSON.stringify({ machines: listed }, null, 2)}\n`);
      return EXIT_OK;
    }
    const line = (m: (typeof listed)[number]) => {
      const own = Object.entries(m.values).map(([k, v]) => `${k}=${v}`);
      const per = Object.entries(m.projects).flatMap(([p, set]) =>
        Object.entries(set).map(([k, v]) => `${p}/${k}=${v}`),
      );
      return `${m.machine}: ${[...own, ...per].join(" ")}`;
    };
    deps.out(
      listed.length === 0 ? "no machine has a stored result\n" : `${listed.map(line).join("\n")}\n`,
    );
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
