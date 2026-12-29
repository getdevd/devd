import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  type PriceRow,
} from "../core/config.ts";
import { appendRows, loadPriceRows, pricesPath, rowFor, utcDate } from "../metrics/prices.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd prices update --file <path> [--from <YYYY-MM-DD>] [--source <text>] [--yes]
       
update reads a price table, shows what changes against the rows in force, and on a "y" on
stdin appends the rows to ~/.devd/prices.json. It never edits or deletes an old row. The table is
JSON (an array of rows) or text with one row per line: provider model input cache_write
cache_read output, in USD per million tokens, split by spaces, commas or "|". A row of the JSON
may leave out effective_from and source; --from (default today, UTC) and --source fill them.
With --yes, no question is asked.
`;

const Flags = z.strictObject({
  file: z.string().min(1).optional(),
  from: z.iso.date().optional(),
  source: z.string().min(1).optional(),
  yes: z.boolean().optional(),
});

const JsonRow = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  effective_from: z.iso.date().optional(),
  input: z.number().nonnegative(),
  cache_write: z.number().nonnegative(),
  cache_read: z.number().nonnegative(),
  output: z.number().nonnegative(),
  source: z.string().min(1).optional(),
});

const TextRow = z.tuple([
  z.string().min(1),
  z.string().min(1),
  z.coerce.number().nonnegative(),
  z.coerce.number().nonnegative(),
  z.coerce.number().nonnegative(),
  z.coerce.number().nonnegative(),
]);

/** The rows of a price table text, or the reason it cannot be read. */
function parseTable(
  text: string,
  from: string,
  source: string,
): { rows: PriceRow[] } | { error: string } {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    const parsed = z.array(JsonRow).safeParse(JSON.parse(trimmed));
    if (!parsed.success) return { error: z.prettifyError(parsed.error) };
    return {
      rows: parsed.data.map((r) => ({
        ...r,
        effective_from: r.effective_from ?? from,
        source: r.source ?? source,
      })),
    };
  }
  const rows: PriceRow[] = [];
  for (const [i, line] of trimmed.split("\n").entries()) {
    const cells = line.split(/[\s,|]+/).filter((c) => c !== "" && !/^-+$/.test(c));
    if (cells.length === 0) continue;
    const row = TextRow.safeParse(cells);
    if (row.success) {
      const [provider, model, input, cache_write, cache_read, output] = row.data;
      rows.push({
        provider,
        model,
        effective_from: from,
        input,
        cache_write,
        cache_read,
        output,
        source,
      });
    } else if (i > 0 || rows.length > 0) {
      // Only a first line that is not a row is taken for a header.
      return { error: `line ${i + 1}: want provider model input cache_write cache_read output` };
    }
  }
  return rows.length === 0 ? { error: "the table has no rows" } : { rows };
}

const money = (r: { input: number; cache_write: number; cache_read: number; output: number }) =>
  `in ${r.input} / cache-write ${r.cache_write} / cache-read ${r.cache_read} / out ${r.output}`;

/** One diff line per new row: against the row now in force, or as new. */
function diffLines(rows: readonly PriceRow[], current: readonly PriceRow[]): string[] {
  return rows.map((r) => {
    const old = rowFor(current, r.provider, r.model, r.effective_from);
    const head = `${r.provider}/${r.model} from ${r.effective_from}`;
    if (old === null) return `+ ${head}: ${money(r)}  (source: ${r.source})`;
    return `~ ${head}: ${money(old)} -> ${money(r)}  (source: ${r.source})`;
  });
}

/** The rows a `--file` holds, or null after an error line. */
function readRows(
  deps: CliDeps,
  file: string,
  from: string,
  source: string,
): readonly PriceRow[] | null {
  let table: ReturnType<typeof parseTable>;
  try {
    const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
    table = parseTable(read(file), from, source);
  } catch (e) {
    deps.err(`devd prices: cannot read ${file}: ${e instanceof Error ? e.message : String(e)}\n`);
    return null;
  }
  if ("error" in table) {
    deps.err(`devd prices: ${table.error}\n`);
    return null;
  }
  return table.rows;
}

async function update(rest: readonly string[], deps: CliDeps, config: Config): Promise<number> {
  const parsed = parseCommand(
    rest,
    {
      file: { type: "string" },
      from: { type: "string" },
      source: { type: "string" },
      yes: { type: "boolean" },
    },
    Flags,
    z.tuple([]),
  );
  if (!parsed.ok || parsed.value.flags.file === undefined) {
    deps.err(`devd prices: ${parsed.ok ? "update needs --file <path>" : parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { file, from = utcDate(deps.clock.now()), source, yes } = parsed.value.flags;
  const rows = readRows(deps, file, from, source ?? `price file ${file}`);
  if (rows === null) return EXIT_FAIL;
  deps.out(`${diffLines(rows, await loadPriceRows(deps.env, config, deps.clock)).join("\n")}\n`);
  if (yes !== true) {
    deps.out("Append these rows? [y/N] ");
    const answer = (await deps.readStdin()).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      deps.out("\nNothing appended.\n");
      return EXIT_FAIL;
    }
  }
  await appendRows(pricesPath(deps.env), deps.clock, () => rows);
  deps.out(`\nAppended ${rows.length} row(s) to ${pricesPath(deps.env)}.\n`);
  return EXIT_OK;
}

export async function pricesCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) {
    deps.err(`devd prices: ${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  if (sub === "update") return update(rest, deps, config.value);
  deps.err(
    `devd prices: ${sub === undefined ? "needs update" : `unknown subcommand ${sub}`}\n${USAGE}`,
  );
  return EXIT_USAGE;
}
