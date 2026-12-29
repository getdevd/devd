import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { spendLines } from "../metrics/spend.ts";
import { readSpend } from "../metrics/spend-read.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { parseSince } from "./metrics.ts";

const USAGE = `usage: devd spend [--since <time>] [--json]

Prints what each card and role costs at list prices, highest first, with its model and the
hours since the card last made progress, then the total. --since takes HH:MM, YYYY-MM-DD or an
ISO date-time; the default is the start of the UTC day. A turn with no price row adds no money
and is counted as unpriced tokens.
`;

const Flags = z.strictObject({ since: z.string().optional(), json: z.boolean().optional() });

/** `devd spend [--since <time>] [--json]`: the cost per card and role, and the total. */
export function spendCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(args, { since: { type: "string" }, json: { type: "boolean" } }, Flags);
  if (!flags.ok) {
    deps.err(`devd spend: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const now = deps.clock.now();
  let from = Math.floor(now / 86_400_000) * 86_400_000;
  if (flags.value.since !== undefined) {
    const parsed = parseSince(flags.value.since, now);
    if (parsed === null) {
      deps.err(
        `devd spend: --since takes HH:MM, YYYY-MM-DD or an ISO date-time, not "${flags.value.since}"\n`,
      );
      return EXIT_USAGE;
    }
    from = parsed;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd spend: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    const { report } = readSpend(store.value, config.value, deps.env, now, from);
    if (flags.value.json === true) {
      deps.out(
        `${JSON.stringify({ from, lines: report.lines, total_usd: report.total_usd }, null, 2)}\n`,
      );
    } else {
      deps.out(`${spendLines(report).join("\n")}\n`);
    }
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
