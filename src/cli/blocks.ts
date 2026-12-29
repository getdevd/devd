import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd blocks [--card <id>] [--limit <n>] [--json]

Prints why cards were blocked, newest first, with each reason in full.
  --card <id>   only this card's blocks
  --limit <n>   at most n blocks, 1 to 100 (default 5)
  --json        print an array of {id, at, card, session, reason}
`;

const OPTIONS: ParseArgsOptionsConfig = {
  card: { type: "string" },
  limit: { type: "string" },
  json: { type: "boolean" },
};
const Flags = z.strictObject({
  card: z.string().min(1).optional(),
  limit: z
    .string()
    .regex(/^[0-9]+$/, "--limit is a whole number from 1 to 100")
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .default(5),
  json: z.boolean().optional(),
});

const BlockData = z.object({ card: z.string(), session: z.string(), reason: z.string() });

type Block = {
  readonly id: number;
  readonly at: number;
  readonly card: string;
  readonly session: string;
  readonly reason: string;
};

function parseBlock(row: { id: number; at: number; data: string }): Block | null {
  let data: unknown;
  try {
    data = JSON.parse(row.data);
  } catch {
    return null;
  }
  const d = BlockData.safeParse(data);
  if (!d.success) return null;
  const { card, session, reason } = d.data;
  return { id: row.id, at: row.at, card, session, reason };
}

const paragraph = (b: Block) =>
  `#${b.id} ${new Date(b.at).toISOString()} ${b.card} ${b.session}\n${b.reason}\n\n`;

/** `devd blocks`: why cards were blocked, read from this machine's event log. */
export function blocksCommand(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(args, OPTIONS, Flags);
  if (!flags.ok) {
    deps.err(`devd blocks: ${flags.error}\n${USAGE}`);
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
    deps.err(`devd blocks: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  let rows: ReturnType<Store["rawEventsOfKind"]>;
  try {
    rows = store.value.rawEventsOfKind("card.blocked");
  } finally {
    store.value.close();
  }
  const parsed = rows.map(parseBlock);
  const skipped = parsed.filter((b) => b === null).length;
  const blocks = parsed
    .filter((b): b is Block => b !== null)
    .filter((b) => flags.value.card === undefined || b.card === flags.value.card)
    .sort((a, b) => b.id - a.id)
    .slice(0, flags.value.limit);
  if (skipped > 0) deps.err(`skipped ${skipped}\n`);
  if (flags.value.json === true) {
    deps.out(`${JSON.stringify(blocks)}\n`);
  } else {
    deps.out(blocks.length === 0 ? "no blocks\n" : blocks.map(paragraph).join(""));
  }
  return EXIT_OK;
}
