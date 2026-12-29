import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { realGroomSeams } from "../tick/groom-seams.ts";
import { runGroomUnit } from "../tick/groom-unit.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd groom-exec <dir>

Internal. Makes the model calls of one groom unit from <dir>/input.json and writes
<dir>/result.json. <dir> is a folder of <devd home>/groom. Started by a tick as a systemd unit.
`;

/** `devd groom-exec`: the process a tick starts outside itself for one phase of one groom. */
export async function groomExecCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd groom-exec: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const dir = resolve(parsed.value.positionals[0]);
  const home = devdHome(deps.env);
  if (dirname(dir) !== join(home, "groom")) {
    deps.err(`devd groom-exec: ${dir} is not a folder of ${join(home, "groom")}\n`);
    return EXIT_USAGE;
  }
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd groom-exec: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    await runGroomUnit(dir, realGroomSeams(deps, config.value, home, store.value));
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
