import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { buildStuckReport, renderStuck } from "../metrics/stuck.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const StuckFlags = z.strictObject({
  days: z.string().optional(),
  "threshold-hours": z.string().optional(),
  json: z.boolean().optional(),
});

/** `devd metrics stuck`: landed cards without progress and owner messages, for each UTC day. */
export function metricsStuckCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    {
      days: { type: "string" },
      "threshold-hours": { type: "string" },
      json: { type: "boolean" },
    },
    StuckFlags,
  );
  if (!flags.ok) {
    deps.err(`devd metrics stuck: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const days = Number(flags.value.days ?? "7");
  const hours = Number(flags.value["threshold-hours"] ?? "6");
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    deps.err("devd metrics stuck: --days takes a whole number from 1 to 90\n");
    return EXIT_USAGE;
  }
  if (!Number.isFinite(hours) || hours <= 0) {
    deps.err("devd metrics stuck: --threshold-hours takes a number above 0\n");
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
    deps.err(`devd metrics stuck: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const closedNow = new Set(
      store.value.trackerCardsAt("done", "canceled").map((c) => `${c.connection}:${c.linear_id}`),
    );
    const report = buildStuckReport({
      events: store.value.listEvents(),
      sessions: store.value.listSessions(),
      messages: store.value.messagesOf(["owner"]),
      closedNow,
      now: deps.clock.now(),
      days,
      thresholdMs: hours * 3_600_000,
    });
    deps.out(
      flags.value.json === true ? `${JSON.stringify(report, null, 2)}\n` : renderStuck(report),
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
