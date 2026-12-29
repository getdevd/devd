/**
 * `devd metrics targets <card> [--project <name>] [--json]`: reads the Targets section of a
 * parent card from the tracker and computes each target over its window from the metrics devd
 * already has. It writes nothing. Exit 0 only when the card has a target with a limit and
 * every target with a limit is met.
 */

import { join } from "node:path";
import { z } from "zod";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { cardRefSafe, trackerId } from "../core/ids.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { gapMeasures } from "../metrics/gap-measures.ts";
import { retroReport } from "../metrics/retro-measures.ts";
import {
  allMet,
  evaluate,
  limitText,
  parseTargets,
  type Reading,
  type TargetResult,
} from "../metrics/targets.ts";
import {
  describeCardError,
  openKeyFileConnection,
  openTlConnection,
  trackerError,
} from "../trackers/cards.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { roleOf } from "./metrics-messages.ts";

const USAGE = "usage: devd metrics targets <card> [--project <name>] [--json]\n";
const DAY_MS = 86_400_000;
/** The fixes measure looks at fixes landed 14 to 28 days ago; its window is fixed. */
const FIXES_WINDOW_DAYS = 28;
const FIXES_NEEDED = 10;
const NO_DATA: Reading = { kind: "unmeasurable", reason: "no data in the window" };

const Flags = z.strictObject({
  project: z.string().min(1).optional(),
  json: z.boolean().optional(),
});

const count = (value: number): Reading => ({ kind: "value", value, unit: "count" });

/** The measure named `name` of the retro report, over the window of `days` days. */
function retroValue(store: Store, config: Config, now: number, days: number, name: string) {
  const report = retroReport(store, config, now, days);
  for (const g of report.groups) for (const m of g.measures) if (m.name === name) return m;
  return undefined;
}

/** `owner_messages`: no data, or prompts recorded before the split, are told apart. */
function ownerMessages(store: Store, config: Config, now: number, days: number): Reading {
  const m = retroValue(store, config, now, days, "owner_messages");
  if (m?.value !== null && m?.value !== undefined) return count(m.value);
  const from = now - days * DAY_MS;
  const old = store
    .eventsOfKind({ since: from }, "owner_prompt", "session.owner-prompt")
    .some((e) => e.at > from && e.at <= now && e.data.source === undefined);
  return old
    ? {
        kind: "unmeasurable",
        reason:
          "the window holds prompts recorded before typed and delivered prompts were told apart",
      }
    : NO_DATA;
}

/** The messages of the window, as `messageCountsIn` returns them; null when the store holds none. */
type MessageRow = ReturnType<Store["messageCountsIn"]>[number];

function messagesIn(store: Store, now: number, days: number): MessageRow[] | null {
  return store.maxMessageId() === 0 ? null : store.messageCountsIn(now - days * DAY_MS, now);
}

type Ctx = { readonly store: Store; readonly config: Config; readonly now: number };
type MetricFn = (c: Ctx, days: number) => Reading;

const retroCount =
  (name: string): MetricFn =>
  (c, days) => {
    const m = retroValue(c.store, c.config, c.now, days, name);
    return m?.value === null || m?.value === undefined ? NO_DATA : count(m.value);
  };

function repeatCause(c: Ctx, days: number): Reading {
  const g = gapMeasures(c.store, c.now, days);
  return g.skipped > 0
    ? {
        kind: "unmeasurable",
        reason: `${g.skipped} of ${g.requests} requests have no card or cause`,
      }
    : count(g.duplicates);
}

function fixesNotReopened(c: Ctx, days: number): Reading {
  if (days !== FIXES_WINDOW_DAYS)
    return {
      kind: "unreadable",
      reason: `the window of fixes_not_reopened is ${FIXES_WINDOW_DAYS}d`,
    };
  const g = gapMeasures(c.store, c.now, days);
  if (g.landed < FIXES_NEEDED)
    return {
      kind: "unmeasurable",
      reason: `${g.landed} fixes landed 14 to 28 days ago; ${FIXES_NEEDED} are needed`,
    };
  return {
    kind: "value",
    value: ((g.landed - g.reopened) / g.landed) * 100,
    unit: "percent",
  };
}

/** The messages to `to` addresses `keep` accepts, over the window; no data on a store with no message. */
function messagesWhere(c: Ctx, days: number, keep: (r: MessageRow) => boolean): Reading {
  const rows = messagesIn(c.store, c.now, days);
  return rows === null ? NO_DATA : count(rows.filter(keep).reduce((sum, r) => sum + r.n, 0));
}

const isStanding = (to: string): boolean => to === "em" || to === "ops" || to.startsWith("tl:");

function otherSenders(c: Ctx, days: number): Reading {
  if (c.config.operator?.enabled !== true)
    return {
      kind: "unmeasurable",
      reason: "no chief of staff: operator.enabled is false in the config",
    };
  return messagesWhere(
    c,
    days,
    (r) => r.to_addr === "owner" && roleOf(c.store, r.from_addr) !== "em",
  );
}

/** The metric table: each id and what computes it. */
const METRICS: ReadonlyMap<string, MetricFn> = new Map<string, MetricFn>([
  ["owner_requests", (c, d) => count(gapMeasures(c.store, c.now, d).requests)],
  ["owner_requests_repeat_cause", repeatCause],
  ["fixes_not_reopened", fixesNotReopened],
  ["owner_messages", (c, d) => ownerMessages(c.store, c.config, c.now, d)],
  ["cards_finished", retroCount("cards_finished")],
  ["cards_verified", retroCount("cards_verified")],
  ["new_tokens_per_landed_card", retroCount("new_tokens_per_landed_card")],
  ["standing_messages", (c, d) => messagesWhere(c, d, (r) => isStanding(r.to_addr))],
  ["owner_window_other_senders", otherSenders],
]);

/** The reader of the metric table: undefined for an id that no metric has. */
const readerOf =
  (c: Ctx) =>
  (metric: string, days: number): Reading | undefined =>
    METRICS.get(metric)?.(c, days);

/** The JSON form of a result. */
function jsonOf(r: TargetResult) {
  return {
    name: r.name,
    metric: r.metric,
    value: r.value,
    limit: typeof r.limit === "object" && r.limit !== null ? limitText(r.limit) : null,
    window_days: r.window_days,
    status: r.status,
    reason: r.reason,
  };
}

/** The description of the card from the tracker, or the exit code after the refusal is printed. */
async function cardText(
  deps: CliDeps,
  config: Config,
  home: string,
  store: Store,
  card: string,
  given: string | undefined,
): Promise<string | number> {
  const project = projectOf(store, config, card, given);
  if (typeof project === "object") {
    deps.err(`devd metrics targets: ${project.refused}\n`);
    return EXIT_FAIL;
  }
  // The key comes from the environment (or the poll file of a TL); on HQ, from the key file.
  const keyed = openTlConnection(config, project, deps.env, home, deps.tracker);
  const open =
    !keyed.ok && keyed.error.kind === "missing-api-key"
      ? openKeyFileConnection(config, project, home, deps.tracker)
      : keyed;
  if (!open.ok) {
    deps.err(`devd metrics targets: ${describeCardError(open.error)}\n`);
    return EXIT_USAGE;
  }
  const detail = await open.value.tracker.card(trackerId(card));
  if (detail.ok) return detail.value.description;
  deps.err(
    `devd metrics targets: ${card}: ${describeCardError(trackerError(open.value, detail.error))}\n`,
  );
  return EXIT_FAIL;
}

/** `devd metrics targets <card> [--project <name>] [--json]`. */
export async function metricsTargetsCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const [card, ...rest] = args;
  const id = cardRefSafe(card);
  const flags = parseFlags(rest, { project: { type: "string" }, json: { type: "boolean" } }, Flags);
  if (!id.success || !flags.ok) {
    deps.err(
      `devd metrics targets: ${flags.ok ? "the first argument is a card id" : flags.error}\n${USAGE}`,
    );
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openReadOnly(config.value.db_path ?? join(home, "devd.db"), deps.clock);
  if (!store.ok) {
    deps.err(`devd metrics targets: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const description = await cardText(
      deps,
      config.value,
      home,
      store.value,
      id.data,
      flags.value.project,
    );
    if (typeof description === "number") return description;
    const read = readerOf({ store: store.value, config: config.value, now: deps.clock.now() });
    const results = parseTargets(description).map((l) => evaluate(l, read));
    const met = allMet(results);
    if (flags.value.json === true)
      deps.out(
        `${JSON.stringify({ card: id.data, all_met: met, targets: results.map(jsonOf) })}\n`,
      );
    else for (const r of results) deps.out(`${r.text}\n`);
    if (!results.some((r) => r.has_limit)) deps.err(`${id.data} has no target with a limit\n`);
    return met ? EXIT_OK : EXIT_FAIL;
  } finally {
    store.value.close();
  }
}

/**
 * The devd project whose connection holds the card: `--project`, else the first project by name
 * that uses the connection of the card's cached row. A refusal text when there is none.
 */
function projectOf(
  store: Store,
  config: Config,
  card: string,
  given: string | undefined,
): string | { readonly refused: string } {
  if (given !== undefined) return given;
  const row = store.listTrackerCards().find((r) => r.linear_id === card);
  if (row === undefined) return { refused: `${card}: not in the tracker cache; pass --project` };
  const projects = config.projects ?? {};
  const name = Object.keys(projects)
    .sort()
    .find((p) => projects[p]?.connection === row.connection);
  return name ?? { refused: `${card}: no project uses connection ${row.connection}` };
}
