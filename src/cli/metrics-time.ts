import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { type Buckets, buildTimeReport, type TimeReport } from "../metrics/time.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { parseSince } from "./metrics.ts";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const BUCKETS: readonly (keyof Buckets)[] = ["working", "idle", "blocked", "down"];

const TimeFlags = z.strictObject({
  since: z.string().optional(),
  role: z.enum(["em", "tl", "engineer"]).optional(),
  json: z.boolean().optional(),
});

const hours = (ms: number) => `${(ms / HOUR).toFixed(1)} h`;
const percent = (part: number, whole: number) =>
  whole <= 0 ? "0%" : `${Math.round((part / whole) * 100)}%`;
const minutes = (ms: number | null) =>
  ms === null ? "no data" : `${(ms / 60_000).toFixed(1)} min`;

const sumOf = (rows: readonly Buckets[], b: keyof Buckets) => rows.reduce((n, r) => n + r[b], 0);

/** The report's figures in milliseconds, with the totals and percentages the text shows. */
function jsonBody(r: TimeReport) {
  const window = r.now - r.since;
  const share = (part: number, whole: number) => (whole <= 0 ? 0 : part / whole);
  const figures = (row: Buckets, noSession: number) => {
    const summed = BUCKETS.reduce((n, b) => n + row[b], 0);
    return {
      working: row.working,
      idle: row.idle,
      blocked: row.blocked,
      down: row.down,
      no_session: noSession,
      percent: {
        no_session_of_window: share(noSession, window),
        working: share(row.working, summed),
        idle: share(row.idle, summed),
        blocked: share(row.blocked, summed),
        down: share(row.down, summed),
      },
    };
  };
  const total = {
    working: sumOf(r.machines, "working"),
    idle: sumOf(r.machines, "idle"),
    blocked: sumOf(r.machines, "blocked"),
    down: sumOf(r.machines, "down"),
  };
  const noSession = r.machines.reduce((n, m) => n + m.no_session, 0);
  return {
    since: r.since,
    now: r.now,
    sessions: r.sessions,
    machines: r.machines.map((m) => ({ machine: m.machine, ...figures(m, m.no_session) })),
    total: figures(total, noSession),
    blocked: r.blocked,
  };
}

function renderText(r: TimeReport): string {
  const window = r.now - r.since;
  const lines: string[] = [];
  const total = { working: 0, idle: 0, blocked: 0, down: 0, no_session: 0 };
  for (const m of r.machines) {
    const sum = BUCKETS.reduce((n, b) => n + m[b], 0);
    const parts = BUCKETS.map((b) => `${b} ${hours(m[b])} (${percent(m[b], sum)})`);
    lines.push(
      `${m.machine}: no live session ${hours(m.no_session)} (${percent(m.no_session, window)} of window), ${parts.join(", ")}`,
    );
    for (const b of BUCKETS) total[b] += m[b];
    total.no_session += m.no_session;
  }
  const sum = BUCKETS.reduce((n, b) => n + total[b], 0);
  const parts = BUCKETS.map((b) => `${b} ${hours(total[b])} (${percent(total[b], sum)})`);
  lines.push(`total: no live session ${hours(total.no_session)}, ${parts.join(", ")}`);
  lines.push(
    `blocked: ${r.blocked.count} exit(s), median wait ${minutes(r.blocked.median)}, longest ${minutes(r.blocked.longest)}`,
  );
  return `${lines.join("\n")}\n`;
}

export function metricsTimeCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    { since: { type: "string" }, role: { type: "string" }, json: { type: "boolean" } },
    TimeFlags,
  );
  if (!flags.ok) {
    deps.err(`devd metrics time: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const now = deps.clock.now();
  let since = now - 7 * DAY;
  if (flags.value.since !== undefined) {
    const parsed = parseSince(flags.value.since, now);
    if (parsed === null) {
      deps.err(
        `devd metrics time: --since takes HH:MM, YYYY-MM-DD or an ISO date-time, not "${flags.value.since}"\n`,
      );
      return EXIT_USAGE;
    }
    since = parsed;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd metrics time: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const report = buildTimeReport(
      store.value.listSessions(),
      store.value.listEvents(),
      { since, now },
      flags.value.role,
    );
    deps.out(
      flags.value.json === true
        ? `${JSON.stringify(jsonBody(report), null, 2)}\n`
        : renderText(report),
    );
  } finally {
    store.value.close();
  }
  return EXIT_OK;
}
