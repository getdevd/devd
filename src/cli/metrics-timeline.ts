import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { buildTimeline, type Timeline } from "../metrics/timeline.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const HOUR = 60 * 60 * 1000;
/** The Engineer cap when the config sets no `maxEngineers`. */
const DEFAULT_CAP = 4;

const TimelineFlags = z.strictObject({
  hours: z.string().optional(),
  json: z.boolean().optional(),
});

export function renderText(t: Timeline): string {
  const lines = t.cards.map((c) => {
    const flow = c.changes.map((s) => s.state).join(" > ") || "no state change";
    const part = (k: string, t: { count: number; duration_s: number }) =>
      `${k} ${t.count} (${t.duration_s} s)`;
    const calls = [part("verify", c.verify), part("review", c.review), part("pmv", c.pmv)].join(
      ", ",
    );
    const wait = `ready-wait ${c.ready_wait_s === null ? "none" : `${c.ready_wait_s} s`}${c.open ? " (open)" : ""}`;
    return `${c.card}: ${flow}; ${wait}; ${calls}${c.landed ? "; landed" : ""}`;
  });
  for (const s of t.idle_spans)
    lines.push(
      `idle ${s.session}: ${s.from} to ${s.to ?? "now"}; reason ${s.reason}${s.idle_unknown ? "; idle_unknown" : ""}`,
    );
  lines.push(
    `landed_per_slot_day: ${t.landed_per_slot_day}`,
    `idle_slot_minutes: ${t.idle_slot_minutes}`,
    `ready_wait_mean_s: ${t.ready_wait_mean_s}`,
    `Coverage: ${t.coverage.complete_join ? "all retained marks joined" : "incomplete join"}; ${t.coverage.unmatched_session_ids} distinct unmatched IDs; ${t.coverage.unattributed_marks} unattributed marks.`,
    t.coverage.limitations,
    `Cap assumption: ${t.assumptions.engineer_cap} (current global cap, or fallback 4). ${t.assumptions.idle_slot_minutes}`,
    t.assumptions.landed_per_slot_day,
  );
  return `${lines.join("\n")}\n`;
}

export function metricsTimelineCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    { hours: { type: "string" }, json: { type: "boolean" } },
    TimelineFlags,
  );
  if (!flags.ok) {
    deps.err(`devd metrics timeline: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const raw = flags.value.hours ?? "24";
  const hours = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(hours > 0) || !Number.isFinite(hours)) {
    deps.err(`devd metrics timeline: --hours takes a number above 0, not "${raw}"\n`);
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
    deps.err(`devd metrics timeline: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const timeline = buildTimeline({
      events: store.value.listEvents(),
      sessions: store.value.listSessions(),
      now: deps.clock.now(),
      windowMs: hours * HOUR,
      engineerCap: config.value.maxEngineers ?? DEFAULT_CAP,
    });
    deps.out(
      flags.value.json === true ? `${JSON.stringify(timeline, null, 2)}\n` : renderText(timeline),
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
