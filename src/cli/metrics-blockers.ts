import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { trackerIdOf } from "../core/ids.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { buildBlockerReport, isManualUnblock, renderBlockerText } from "../metrics/blockers.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const Flags = z.strictObject({ card: z.string().min(1).optional(), json: z.boolean().optional() });

/** `devd metrics blockers [--card <id>] [--json]`: the blocker measure for each UTC day. */
export function metricsBlockersCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(args, { card: { type: "string" }, json: { type: "boolean" } }, Flags);
  if (!flags.ok) {
    deps.err(`devd metrics blockers: ${flags.error}\n`);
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
    deps.err(`devd metrics blockers: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const { card } = flags.value;
    const all = store.value.listEvents();
    // A card is named by its key or by its tracker id; events and blockers hold either form.
    const same = (c: unknown) =>
      typeof c === "string" && card !== undefined && trackerIdOf(c) === trackerIdOf(card);
    const events = card === undefined ? all : all.filter((e) => same(e.data.card));
    const days = buildBlockerReport(events);
    if (card === undefined) {
      deps.out(
        flags.value.json === true
          ? `${JSON.stringify({ days }, null, 2)}\n`
          : renderBlockerText(days),
      );
      return EXIT_OK;
    }
    const blockers = store.value
      .listBlockers({ all: true })
      .filter((b) => same(b.card))
      .map((b) => ({
        ...b,
        messages: store.value.countBlockerMessages(b.id),
      }));
    const manual = events.filter(isManualUnblock);
    if (flags.value.json === true)
      deps.out(`${JSON.stringify({ card, blockers, manual_unblocks: manual, days }, null, 2)}\n`);
    else
      deps.out(
        `${blockers.map((b) => `blocker ${b.id} ${b.cause} ${b.state} owner ${b.owner} tl ${b.tl_deliveries} em ${b.em_deliveries}${b.fixture === 1 ? " fixture" : ""}`).join("\n") || "no blockers"}\nmanual unblocks: ${manual.length}\n`,
      );
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
