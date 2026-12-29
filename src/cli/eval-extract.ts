import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ESCALATED = /^escalated from ask (\d+), unanswered:/;
const CARD = /[A-Z][A-Z0-9]*-\d+/;

const USAGE = "usage: devd eval extract --out <dir> [--db <path>] [--since <epoch ms>]\n";

const Flags = z.strictObject({
  db: z.string().min(1).optional(),
  out: z.string().min(1),
  since: z.string().regex(/^\d+$/, "must be an epoch in milliseconds").optional(),
});

type Row = {
  readonly id: number;
  readonly type: string;
  readonly from_addr: unknown;
  readonly to_addr: unknown;
  readonly text: unknown;
};

/** The case file for one message. `decisions` and `sessions` stay null: the store keeps no history. */
type EvalCase = {
  readonly id: number;
  readonly type: string;
  readonly from: string;
  readonly to: string;
  readonly card: string | null;
  readonly text: string;
  readonly decisions: null;
  readonly sessions: null;
};

function isTarget(type: string, to: string): boolean {
  return (type === "ask" && to === "owner") || to === "em" || to.startsWith("tl:");
}

function toCase(row: Row, from: string, to: string, text: string): EvalCase {
  return {
    id: row.id,
    type: row.type,
    from,
    to,
    card: CARD.exec(text)?.[0] ?? null,
    text,
    decisions: null,
    sessions: null,
  };
}

/** Reads the rows of one database, read-only. Null when it cannot be opened or read. */
function readRows(path: string, since: number): Row[] | null {
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    return db
      .query<Row, [number]>(
        "SELECT id, type, from_addr, to_addr, text FROM messages WHERE created_at >= ? ORDER BY id",
      )
      .all(since);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Builds a case for each eligible row; reports each row it must skip. */
function eligibleCases(rows: readonly Row[], deps: CliDeps): Map<number, EvalCase> {
  const eligible = new Map<number, EvalCase>();
  for (const row of rows) {
    if (typeof row.text !== "string" || row.text === "") {
      deps.err(`skipped ${row.id}: text is empty or not a string\n`);
      continue;
    }
    if (typeof row.from_addr !== "string") {
      deps.err(`skipped ${row.id}: from_addr is not a string\n`);
      continue;
    }
    if (typeof row.to_addr !== "string") {
      deps.err(`skipped ${row.id}: to_addr is not a string\n`);
      continue;
    }
    if (!isTarget(row.type, row.to_addr)) continue;
    eligible.set(row.id, toCase(row, row.from_addr, row.to_addr, row.text));
  }
  return eligible;
}

/** Drops an escalation of an eligible ask, and all but the lowest-id escalation of any other. */
function dedupe(eligible: ReadonlyMap<number, EvalCase>): EvalCase[] {
  const kept: EvalCase[] = [];
  const escalatedSeen = new Set<number>();
  for (const c of eligible.values()) {
    const target = ESCALATED.exec(c.text)?.[1];
    if (target !== undefined) {
      const n = Number(target);
      if (eligible.has(n) || escalatedSeen.has(n)) continue;
      escalatedSeen.add(n);
    }
    kept.push(c);
  }
  return kept;
}

/** `devd eval extract`: writes one case file per owner ask and per TL/EM inbox message. */
export function evalExtractCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    { db: { type: "string" }, out: { type: "string" }, since: { type: "string" } },
    Flags,
  );
  if (!flags.ok) {
    deps.err(`devd eval extract: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const dbPath = flags.value.db ?? join(devdHome(deps.env), "devd.db");
  const since =
    flags.value.since === undefined ? deps.clock.now() - WEEK_MS : Number(flags.value.since);
  const rows = readRows(dbPath, since);
  if (rows === null) {
    deps.err(`devd eval extract: cannot open ${dbPath}\n`);
    return EXIT_FAIL;
  }

  const kept = dedupe(eligibleCases(rows, deps));

  mkdirSync(flags.value.out, { recursive: true });
  for (const c of kept) {
    writeFileSync(join(flags.value.out, `case-${c.id}.json`), `${JSON.stringify(c, null, 2)}\n`);
  }
  return EXIT_OK;
}
