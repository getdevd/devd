import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import {
  buildTop,
  type Comparison,
  compareTop,
  DAY_MS,
  displayTop,
  readTopInput,
  type TopReport,
  type TopValues,
  type WaveValues,
} from "../metrics/top.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const Flags = z.strictObject({
  days: z.string().optional(),
  end: z.string().optional(),
  json: z.boolean().optional(),
  compare: z.string().optional(),
});

/** A UTC day `YYYY-MM-DD` as the epoch ms of its midnight; null for any other text. */
function parseDay(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const ms = Date.parse(`${text}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(text) ? ms : null;
}

/** `<day>..<day>`, both days inside the window: its start and its exclusive end. */
function parseWindow(text: string): { start: number; end: number } | null {
  const [from, to, ...rest] = text.split("..");
  if (from === undefined || to === undefined || rest.length > 0) return null;
  const start = parseDay(from);
  const last = parseDay(to);
  return start === null || last === null || last < start ? null : { start, end: last + DAY_MS };
}

const shown = (v: number | null): string => (v === null ? "no data" : String(v));

/** The five numbers of a switch wave, in the order of the goal. */
const wave = (d: WaveValues): string =>
  `done cards ${shown(d.done_cards)}, CANNOT_JUDGE share ${shown(d.cannot_judge_share)}, stalls ${shown(d.stalls)}, tokens per done card ${shown(d.tokens_per_done_card)}, standing messages ${shown(d.standing_messages)}`;

function renderReport(r: TopReport): string {
  const lines = [`${r.days.length} UTC days to ${r.end} (exclusive)`];
  for (const d of r.days)
    lines.push(
      `${d.day}: ${wave(d)}; throughput ${shown(d.throughput)}, autonomy ${shown(d.autonomy)}, tokens per verified card ${shown(d.token_efficiency)}, speed median ${shown(d.speed_median)} h p90 ${shown(d.speed_p90)} h; guards: cache hit rate ${shown(d.guards.cache_hit_rate)}, owner escalations ${shown(d.guards.owner_escalations)}, replay agreement ${shown(d.guards.replay_agreement)}, harmful-wrong ${shown(d.guards.harmful_wrong)}, reopen rate ${shown(d.guards.reopen_rate)}, stalled cards ${shown(d.guards.stalled_cards)}, overdue asks ${shown(d.guards.overdue_asks)}`,
    );
  lines.push(`window: ${wave(r.window)}`);
  return `${lines.join("\n")}\n`;
}

function renderComparison(c: Comparison): string {
  const why = c.reasons.length === 0 ? "" : `: ${c.reasons.join("; ")}`;
  return `${[`${c.verdict}${why}`, ...c.lines].join("\n")}\n`;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: parse the flags, then read and report, in one place.
export function metricsTopCommand(args: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    args,
    {
      days: { type: "string" },
      end: { type: "string" },
      json: { type: "boolean" },
      compare: { type: "string" },
    },
    Flags,
    z.array(z.string()).max(1),
  );
  if (!parsed.ok) {
    deps.err(`devd metrics top: ${parsed.error}\n`);
    return EXIT_USAGE;
  }
  const { days: daysText, end: endText, json, compare } = parsed.value.flags;
  const second = parsed.value.positionals[0];
  const fail = (why: string) => {
    deps.err(`devd metrics top: ${why}\n`);
    return EXIT_USAGE;
  };
  const before = compare === undefined ? null : parseWindow(compare);
  const after = second === undefined ? null : parseWindow(second);
  if (compare !== undefined) {
    if (before === null || after === null || daysText !== undefined || endText !== undefined)
      return fail(
        "--compare takes two UTC day windows like 2026-12-01..2026-12-03 2026-12-04..2026-12-07, and no --days or --end",
      );
  } else if (second !== undefined)
    return fail("unexpected argument; use --compare for two windows");
  const days = daysText === undefined ? 7 : /^\d+$/.test(daysText) ? Number(daysText) : 0;
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650)
    return fail("--days takes a whole number from 1 to 3650");
  const today = Math.floor(deps.clock.now() / DAY_MS) * DAY_MS;
  const end = endText === undefined ? today : parseDay(endText);
  if (end === null) return fail("--end takes a UTC day like 2026-12-08");
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return fail(describeStoreError(store.error));
  try {
    const window = (w: { start: number; end: number }): TopValues =>
      buildTop(
        readTopInput(store.value, config.value, w.end, (w.end - w.start) / DAY_MS),
        w.end,
        (w.end - w.start) / DAY_MS,
      ).window;
    if (before !== null && after !== null) {
      const c = compareTop(window(before), window(after));
      deps.out(json === true ? `${JSON.stringify(c, null, 2)}\n` : renderComparison(c));
      return c.verdict === "PASS" ? EXIT_OK : EXIT_FAIL;
    }
    const report = displayTop(
      buildTop(readTopInput(store.value, config.value, end, days), end, days),
    );
    deps.out(json === true ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
