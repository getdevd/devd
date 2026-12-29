import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { VERSION } from "../core/version.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const time = z.iso.datetime({ offset: true });
const flags = z.strictObject({
  db: z.string(),
  export: z.string(),
  start: time,
  end: time,
  cutoff: time,
  "snapshot-at": time,
});
const options: ParseArgsOptionsConfig = {
  db: { type: "string" },
  export: { type: "string" },
  start: { type: "string" },
  end: { type: "string" },
  cutoff: { type: "string" },
  "snapshot-at": { type: "string" },
};
const input = z.strictObject({
  tracker: z.string().min(1),
  exportedAt: time,
  coverage: z.string().min(1),
  complete: z.boolean(),
  issues: z.array(z.strictObject({ id: z.string().min(1), completedAt: time.nullish() })),
});
const Events = z.array(
  z.object({ id: z.number(), at: z.number(), kind: z.string(), data: z.string() }),
);
const Sessions = z.array(
  z.object({
    session_id: z.string(),
    card_id: z.string().nullable(),
    role: z.string(),
    started_at: z.number(),
  }),
);
const Handoffs = z.array(
  z.object({
    event_id: z.number(),
    session_id: z.string(),
    card_id: z.string(),
    attempt: z.number(),
    form: z.string(),
  }),
);
const Cards = z.array(z.object({ linear_id: z.string(), connection: z.string() }));
const clears = new Set([
  "card.unblocked",
  "card.landed",
  "card.finished",
  "card.moved",
  "card.done",
]);
function fields(text: string): { card?: string; session?: string } {
  try {
    const row = z
      .object({ card: z.unknown().optional(), session: z.unknown().optional() })
      .parse(JSON.parse(text));
    return {
      ...(typeof row.card === "string" ? { card: row.card } : {}),
      ...(typeof row.session === "string" ? { session: row.session } : {}),
    };
  } catch {
    return {};
  }
}

/** Report from a disposable fixed snapshot and saved completion export. */
export function escalationsCommand(
  args: readonly string[],
  deps: Pick<CliDeps, "out" | "err">,
): number {
  const parsed = parseFlags(args, options, flags);
  if (!parsed.ok) {
    deps.err(`metrics escalations: ${parsed.error}\n`);
    return EXIT_USAGE;
  }
  const f = parsed.value;
  try {
    const exported = readFileSync(f.export);
    const source = input.parse(JSON.parse(exported.toString()));
    const start = Date.parse(f.start),
      end = Date.parse(f.end),
      cutoff = Date.parse(f.cutoff);
    if (
      !(
        start < end &&
        end <= cutoff &&
        cutoff <= Date.parse(f["snapshot-at"]) &&
        cutoff <= Date.parse(source.exportedAt)
      )
    )
      throw new Error("invalid window or evidence cutoff");
    if (new Set(source.issues.map((i) => i.id)).size !== source.issues.length)
      throw new Error("duplicate issue IDs");
    if (existsSync(`${f.db}-wal`))
      throw new Error("snapshot must be a standalone SQLite backup without a WAL");
    const bytes = readFileSync(f.db);
    const db = new Database(f.db, { readonly: true, strict: true });
    let events: z.infer<typeof Events>,
      sessions: z.infer<typeof Sessions>,
      handoffs: z.infer<typeof Handoffs>,
      cards: z.infer<typeof Cards>,
      schema: unknown;
    try {
      events = Events.parse(
        db.query("SELECT id, at, kind, data FROM events WHERE at <= ?").all(cutoff),
      );
      sessions = Sessions.parse(
        db.query("SELECT session_id, card_id, role, started_at FROM sessions").all(),
      );
      handoffs = Handoffs.parse(
        db.query("SELECT event_id, session_id, card_id, attempt, form FROM handoffs").all(),
      );
      cards = Cards.parse(db.query("SELECT linear_id, connection FROM tracker_cards").all());
      schema = db.query("PRAGMA user_version").get();
    } finally {
      db.close();
    }
    assertSnapshotUnchanged(f.db, bytes);
    const result = account(f, source, events, sessions, handoffs, cards, schema, bytes, exported);
    deps.out(`${JSON.stringify(result, null, 2)}\n`);
    return EXIT_OK;
  } catch (error) {
    deps.err(`metrics escalations: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAIL;
  }
}

function account(
  f: z.infer<typeof flags>,
  source: z.infer<typeof input>,
  events: z.infer<typeof Events>,
  sessions: z.infer<typeof Sessions>,
  handoffs: z.infer<typeof Handoffs>,
  cards: z.infer<typeof Cards>,
  schema: unknown,
  bytes: Buffer,
  exported: Buffer,
) {
  const start = Date.parse(f.start),
    end = Date.parse(f.end);
  const connections = new Map<string, Set<string>>();
  for (const c of cards) {
    const set = connections.get(c.linear_id) ?? new Set<string>();
    set.add(c.connection);
    connections.set(c.linear_id, set);
  }
  const trusted = (id: string) => {
    const set = connections.get(id);
    return set?.size === 1 && set.has(source.tracker);
  };
  const bySession = new Map(sessions.map((s) => [s.session_id, s]));
  const missingCompletion = source.issues.filter(
    (i) => i.completedAt === null || i.completedAt === undefined,
  ).length;
  const completed = source.issues.filter(
    (i): i is { id: string; completedAt: string } =>
      i.completedAt !== null &&
      i.completedAt !== undefined &&
      Date.parse(i.completedAt) >= start &&
      Date.parse(i.completedAt) < end,
  );
  const excluded = {
    missingTracker: 0,
    ambiguousTracker: 0,
    otherTracker: 0,
    noEngineerSession: 0,
    sessionAfterCompletion: 0,
  };
  const cohort = completed.filter((issue) => {
    const names = connections.get(issue.id);
    if (names === undefined) {
      excluded.missingTracker++;
      return false;
    }
    if (names.size !== 1) {
      excluded.ambiguousTracker++;
      return false;
    }
    if (!names.has(source.tracker)) {
      excluded.otherTracker++;
      return false;
    }
    const matching = sessions.filter((s) => s.role === "engineer" && s.card_id === issue.id);
    if (matching.length === 0) {
      excluded.noEngineerSession++;
      return false;
    }
    if (matching.every((s) => s.started_at > Date.parse(issue.completedAt))) {
      excluded.sessionAfterCompletion++;
      return false;
    }
    return true;
  });
  const blocks = events.filter((e) => e.kind === "card.blocked");
  const details = cohort.map((issue) => {
    const applicable = blocks.filter(
      (e) => fields(e.data).card === issue.id && e.at <= Date.parse(issue.completedAt),
    );
    const episodes = new Set<string>();
    let unproven = 0;
    for (const e of applicable.filter((e) => e.at >= start)) {
      const id = fields(e.data).session;
      const s = id === undefined ? undefined : bySession.get(id);
      const match = handoffs.filter(
        (h) =>
          h.event_id === e.id &&
          h.form === "blocked" &&
          h.session_id === id &&
          h.card_id === issue.id,
      );
      if (
        s?.role !== "engineer" ||
        s.card_id !== issue.id ||
        match.length !== 1 ||
        match[0] === undefined
      ) {
        unproven++;
        continue;
      }
      episodes.add(JSON.stringify([id, match[0].attempt]));
    }
    return {
      id: issue.id,
      episodes: episodes.size,
      unproven,
      beforeWindow: applicable.filter((e) => e.at < start).length,
    };
  });
  const latest = blockedCards(events, bySession);
  const result = {
    window: { start: f.start, end: f.end, cutoff: f.cutoff, snapshotAt: f["snapshot-at"] },
    source: {
      reportVersion: 1,
      devdVersion: VERSION,
      tracker: source.tracker,
      exportedAt: source.exportedAt,
      coverage: source.coverage,
      complete: source.complete,
      schema,
      dbSha256: createHash("sha256").update(bytes).digest("hex"),
      exportSha256: createHash("sha256").update(exported).digest("hex"),
    },
    observed: {
      issues: details.length,
      episodes: details.reduce((n, d) => n + d.episodes, 0),
      details,
      excludedIssues: completed.length - cohort.length,
      excludedReasons: excluded,
      missingCompletion,
      malformedBlocks: blocks.filter((e) => fields(e.data).card === undefined).length,
      unattributedBlocks: blocks.filter((e) => {
        const data = fields(e.data);
        if (data.card === undefined || data.session === undefined) return true;
        const row = bySession.get(data.session);
        return row?.role !== "engineer" || row.card_id !== data.card;
      }).length,
      ambiguousBlockCards: new Set(
        blocks
          .map((e) => fields(e.data).card)
          .filter((id): id is string => id !== undefined && !trusted(id)),
      ).size,
      unprovenCohortBlocks: details.reduce((n, row) => n + row.unproven, 0),
      unprovenBlocks: blocks.filter((e) => {
        const data = fields(e.data);
        if (data.card === undefined || data.session === undefined) return true;
        const session = bySession.get(data.session);
        const matches = handoffs.filter(
          (h) =>
            h.event_id === e.id &&
            h.form === "blocked" &&
            h.card_id === data.card &&
            h.session_id === data.session,
        );
        return (
          session?.role !== "engineer" || session.card_id !== data.card || matches.length !== 1
        );
      }).length,
      excludedPreWindowBlocks: details.reduce((n, row) => n + row.beforeWindow, 0),
      knownBlockedCards: [...latest]
        .filter(([card, v]) => trusted(card) && v.engineer && v.blocked > v.cleared)
        .map(([card]) => card)
        .sort(),
      unknownBlockedCards: [...latest]
        .filter(([card, v]) => v.blocked > v.cleared && (!trusted(card) || !v.engineer))
        .map(([card]) => card)
        .sort(),
    },
    observedRate:
      source.complete &&
      missingCompletion === 0 &&
      completed.length === cohort.length &&
      details.length > 0 &&
      details.every((row) => row.unproven === 0 && row.beforeWindow === 0) &&
      blocks.every((e) => fields(e.data).card !== undefined)
        ? details.reduce((n, row) => n + row.episodes, 0) / details.length
        : null,
    rate: null,
    limitations:
      "Local records only. Missing history and silent stalls are unknown. Definitive rate unavailable because local coverage cannot be proven; any observed rate is local, not a fleet baseline.",
  };
  return result;
}

function blockedCards(
  events: z.infer<typeof Events>,
  bySession: Map<string, z.infer<typeof Sessions>[number]>,
) {
  const latest = new Map<string, { blocked: number; cleared: number; engineer: boolean }>();
  for (const e of events) {
    if (e.kind !== "card.blocked" && !clears.has(e.kind)) continue;
    const card = fields(e.data).card;
    if (card === undefined) continue;
    const item = latest.get(card) ?? { blocked: -1, cleared: -1, engineer: false };
    if (e.kind === "card.blocked" && e.at >= item.blocked) {
      item.blocked = e.at;
      item.engineer = engineerBlock(e, card, bySession);
    } else if (e.kind !== "card.blocked") item.cleared = Math.max(item.cleared, e.at);
    latest.set(card, item);
  }
  return latest;
}

function engineerBlock(
  event: z.infer<typeof Events>[number],
  card: string,
  sessions: Map<string, z.infer<typeof Sessions>[number]>,
): boolean {
  const session = fields(event.data).session;
  if (session === undefined) return false;
  const row = sessions.get(session);
  return row?.role === "engineer" && row.card_id === card && row.started_at <= event.at;
}

/** Reject a snapshot changed while it was being read. */
export function assertSnapshotUnchanged(path: string, original: Buffer): void {
  if (existsSync(`${path}-wal`) || !readFileSync(path).equals(original))
    throw new Error("snapshot changed during read");
}
