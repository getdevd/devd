import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { buildOpenStuckReport, renderOpenStuckText } from "../metrics/open-stuck.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const OpenStuckFlags = z.strictObject({
  days: z.string().optional(),
  json: z.boolean().optional(),
});

function parseDays(raw: string): number | null {
  const days = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(days) && days >= 1 && days <= 3650 ? days : null;
}

/** The cards whose own stage is done or canceled. */
function closedInTracker(store: Store): Set<string> {
  return new Set(store.trackerCardsAt("done", "canceled").map((row) => row.linear_id));
}

export function metricsOpenStuckCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    { days: { type: "string" }, json: { type: "boolean" } },
    OpenStuckFlags,
  );
  if (!flags.ok) {
    deps.err(`devd metrics open-stuck: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const raw = flags.value.days ?? "7";
  const days = parseDays(raw);
  if (days === null) {
    deps.err(`devd metrics open-stuck: --days takes a whole number from 1 to 3650, not "${raw}"\n`);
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
    deps.err(`devd metrics open-stuck: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const trackerClosed = closedInTracker(store.value);
    const report = buildOpenStuckReport({
      events: store.value.listEvents(),
      sessions: store.value.listSessions(),
      waits: store.value.pmvWaitMarks(),
      messages: store.value.ownerAsks(),
      trackerClosed,
      now: deps.clock.now(),
      days,
    });
    deps.out(
      flags.value.json === true
        ? `${JSON.stringify(report, null, 2)}\n`
        : renderOpenStuckText(report),
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
