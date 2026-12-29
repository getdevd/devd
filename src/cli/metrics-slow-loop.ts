/**
 * `devd metrics slow-loop [--end <UTC>] [--json]`: the nine measures of the slow loop over the
 * 24 hours that end at `--end` (default now), from the store and the usage log only. The
 * retro stores the same measures once a day.
 */

import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { readSlowLoopInput, slowLoopLines, slowLoopMeasures } from "../metrics/slow-loop.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { parseUtc } from "./metrics-fleet.ts";

const Flags = z.strictObject({ end: z.string().optional(), json: z.boolean().optional() });

export function metricsSlowLoopCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(args, { end: { type: "string" }, json: { type: "boolean" } }, Flags);
  const end =
    flags.ok && flags.value.end !== undefined ? parseUtc(flags.value.end) : deps.clock.now();
  if (!flags.ok || end === null) {
    deps.err(
      "usage: devd metrics slow-loop [--end <UTC>] [--json]\n--end takes a UTC time like 2026-12-04T16:39:00Z\n",
    );
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openReadOnly(config.value.db_path ?? join(home, "devd.db"), deps.clock);
  if (!store.ok) {
    deps.err(`devd metrics slow-loop: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const loop = slowLoopMeasures(readSlowLoopInput(store.value, end), end);
    deps.out(
      flags.value.json === true
        ? `${JSON.stringify(loop, null, 2)}\n`
        : `${slowLoopLines(loop).join("\n")}\n`,
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
