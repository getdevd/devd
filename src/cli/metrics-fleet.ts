import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { VERSION } from "../core/version.ts";
import {
  buildFleet,
  type CapacityRecord,
  compareFleet,
  FLEET_EVENT_KINDS,
  type FleetComparison,
  type FleetEvent,
  type FleetReport,
  type FleetSession,
  type FleetTurn,
} from "../metrics/fleet.ts";
import { datedPricer, readPriceRows } from "../metrics/prices.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const DAY = 24 * 60 * 60 * 1000;

const FleetFlags = z.strictObject({
  start: z.string().optional(),
  end: z.string().optional(),
  slots: z.string().optional(),
  json: z.boolean().optional(),
  compare: z.string().optional(),
});

/** A window `<from>..<to>` in UTC; null for any other text or an empty window. */
function parseWindow(text: string): { start: number; end: number } | null {
  const [from, to, ...rest] = text.split("..");
  if (from === undefined || to === undefined || rest.length > 0) return null;
  const start = parseUtc(from);
  const end = parseUtc(to);
  return start === null || end === null || end <= start ? null : { start, end };
}

const fmt = (v: number | null, unit = "") => (v === null ? "n/a" : `${v}${unit}`);

function windowLine(name: string, w: FleetComparison["before"]): string {
  const why =
    w.inconclusive_reasons.length > 0 ? `; inconclusive: ${w.inconclusive_reasons.join(", ")}` : "";
  return `${name} ${w.window.start_iso}..${w.window.end_iso}: verified/day ${w.verified_issues_per_day} (n=${w.verified_issues}); completion median ${fmt(w.median_completion_s, " s")} p90 ${fmt(w.p90_completion_s, " s")} (n=${w.completion_sample_size}); unfinished ${w.unfinished_issues}, median age ${fmt(w.median_unfinished_age_s, " s")}; preventable ${w.preventable_slot_minutes} slot-min; spend $${w.average_daily_usd}/day over ${w.window_days} days${why}`;
}

function renderComparison(c: FleetComparison): string {
  const lines = [
    `devd ${c.version}; verdict ${c.verdict}`,
    windowLine("before", c.before),
    windowLine("after", c.after),
  ];
  return `${lines.join("\n")}\n`;
}

/** A UTC time as `YYYY-MM-DDTHH:MM[:SS]Z`; null for any other text. */
export function parseUtc(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/** The extra store copies in `<home>/stores/*.db`, in name order. */
function workerDbs(home: string): string[] {
  const dir = join(home, "stores");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => n.endsWith(".db"))
    .sort()
    .map((n) => join(dir, n));
}

function unpricedNote(d: FleetReport["days"][number]): string {
  if (!d.price_coverage.inconclusive) return "";
  const names = [...d.price_coverage.no_price, ...d.price_coverage.no_usage].map(
    (p) => `${p.role}/${p.provider}`,
  );
  return `, cash spend inconclusive: ${names.join(", ")}`;
}

function renderText(r: FleetReport): string {
  const t = r.totals;
  const lines = [
    `window ${r.window.start_iso} to ${r.window.end_iso} (end exclusive); devd ${r.version}`,
    `verified issues ${t.distinct_verified_issues}; landed-only and done-only are separate columns below`,
    `slot-hours: ${t.occupied_slot_hours} occupied of ${t.configured_slot_hours} configured (capacity ${r.capacity.source}); ${t.unknown_capacity_hours} h with unknown capacity`,
    `zero sessions ${t.zero_session_minutes} min; peak occupancy ${t.peak_occupancy}; preventable ${t.preventable_slot_minutes} slot-min; occupied-but-idle ${t.occupied_idle_slot_minutes} slot-min`,
  ];
  for (const d of r.days)
    lines.push(
      `${d.day}: verified ${d.verified_issues}, landed-only ${d.landed_only_issues}, done-only ${d.done_only_issues}, preventable ${d.slots.preventable_slot_minutes} min, tokens ${d.tokens}${unpricedNote(d)}`,
    );
  for (const d of r.trend7)
    lines.push(`7d to ${d.day}: ${d.verified_issues_per_day} verified/day, $${d.usd}`);
  const w = r.stage_waits;
  lines.push(
    `stage waits (n=${w.sample_size}): total median ${w.total_s.median} s p90 ${w.total_s.p90} s; to start ${w.waiting_to_start_s.median} s; working ${w.working_s.median} s; after review ${w.waiting_after_review_s.median} s; unfinished eligible ${w.unfinished_eligible.count}`,
  );
  return `${lines.join("\n")}\n`;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: read each store, then report, in one place.
export function metricsFleetCommand(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    {
      start: { type: "string" },
      end: { type: "string" },
      slots: { type: "string" },
      json: { type: "boolean" },
      compare: { type: "string" },
    },
    FleetFlags,
    z.array(z.string()).max(1),
  );
  if (!parsed.ok) {
    deps.err(`devd metrics fleet: ${parsed.error}\n`);
    return EXIT_USAGE;
  }
  const flags = { value: parsed.value.flags };
  const second = parsed.value.positionals[0];
  const comparing = flags.value.compare !== undefined;
  const beforeWindow = comparing ? parseWindow(flags.value.compare ?? "") : null;
  const afterWindow = second === undefined ? null : parseWindow(second);
  if (comparing) {
    if (
      beforeWindow === null ||
      afterWindow === null ||
      flags.value.start !== undefined ||
      flags.value.end !== undefined
    ) {
      deps.err(
        "devd metrics fleet: --compare takes two UTC windows like 2026-12-01T00:00Z..2026-12-03T00:00Z, and no --start or --end\n",
      );
      return EXIT_USAGE;
    }
  } else if (second !== undefined) {
    deps.err("devd metrics fleet: unexpected argument; use --compare for two windows\n");
    return EXIT_USAGE;
  }
  const today = Math.floor(deps.clock.now() / DAY) * DAY;
  const end =
    beforeWindow !== null
      ? beforeWindow.end
      : flags.value.end === undefined
        ? today
        : parseUtc(flags.value.end);
  const start =
    beforeWindow !== null
      ? beforeWindow.start
      : flags.value.start === undefined
        ? (end ?? today) - 7 * DAY
        : parseUtc(flags.value.start);
  if (start === null || end === null || end <= start) {
    deps.err(
      "devd metrics fleet: --start and --end take UTC times like 2026-12-04T16:39:00Z, and --end is after --start\n",
    );
    return EXIT_USAGE;
  }
  const slotsText = flags.value.slots;
  const slots = slotsText === undefined ? undefined : Number(slotsText);
  if (slots !== undefined && !(Number.isInteger(slots) && slots > 0)) {
    deps.err("devd metrics fleet: --slots takes a whole number above 0\n");
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const paths = [config.value.db_path ?? join(home, "devd.db"), ...workerDbs(home)];
  const events: FleetEvent[] = [];
  const sessions = new Map<string, FleetSession>();
  const cardClasses = new Map<string, string | null>();
  const cardRepos = new Map<string, string>();
  const turns: FleetTurn[] = [];
  for (const path of paths) {
    const opened = Store.openReadOnly(path, deps.clock);
    const store = opened.ok ? opened : Store.openAt(path, config.value, deps.clock);
    if (!store.ok) {
      deps.err(`devd metrics fleet: ${path}: ${describeStoreError(store.error)}\n`);
      return EXIT_USAGE;
    }
    try {
      events.push(...store.value.eventsOfKind(...FLEET_EVENT_KINDS));
      for (const s of store.value.listSessions()) sessions.set(s.session_id, s);
      for (const c of store.value.listCards()) {
        cardClasses.set(c.card_id, c.card_class);
        cardRepos.set(c.card_id, c.repo);
      }
      for (const t of store.value.turnDays(start - DAY))
        turns.push({
          session_id: t.session_id,
          runtime: t.tool ?? "claude",
          model: t.model,
          at: t.at,
          input: t.input_tokens,
          cache_read: t.cache_read_tokens,
          cache_write: t.cache_creation_tokens,
          output: t.output_tokens,
        });
    } finally {
      store.value.close();
    }
  }
  const capacity: CapacityRecord[] = events
    .filter((e) => e.kind === "capacity.set" && typeof e.data.slots === "number")
    .map((e) => ({
      at: e.at,
      slots: Number(e.data.slots),
      ...(typeof e.data.machine === "string" ? { machine: e.data.machine } : {}),
    }));
  const machineRepos = new Map(
    Object.entries(config.value.machines ?? {}).map(([name, m]) => [
      name,
      new Set(Object.keys(m.repos ?? {})),
    ]),
  );
  const build = (window: { start: number; end: number }) =>
    buildFleet({
      window,
      events,
      sessions: [...sessions.values()],
      cardClasses,
      cardRepos,
      machineRepos,
      turns,
      pricer: datedPricer(
        readPriceRows(deps.env, config.value, { now: () => window.end }),
        config.value,
      ),
      capacity,
      ...(slots === undefined ? {} : { fallbackSlots: slots }),
      version: VERSION,
    });
  if (beforeWindow !== null && afterWindow !== null) {
    const c = compareFleet(build(beforeWindow), build(afterWindow), config.value.spend?.day_usd);
    deps.out(flags.value.json === true ? `${JSON.stringify(c, null, 2)}\n` : renderComparison(c));
    return EXIT_OK;
  }
  const report = build({ start, end });
  deps.out(flags.value.json === true ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));
  return EXIT_OK;
}
