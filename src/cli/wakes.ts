import { join } from "node:path";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd wakes

Prints the count of TL wakes by cause for the last 24 hours, over all TL sessions.
`;

const DAY_MS = 24 * 60 * 60_000;

/** `devd wakes`: one `<cause> <count>` line for each cause with a wake in the last 24 hours. */
export function wakesCommand(args: readonly string[], deps: CliDeps): number {
  if (args.length > 0) {
    deps.err(`devd wakes: takes no arguments\n${USAGE}`);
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
    deps.err(`devd wakes: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    for (const w of store.value.wakeCounts(deps.clock.now() - DAY_MS))
      deps.out(`${w.cause} ${w.count}\n`);
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
