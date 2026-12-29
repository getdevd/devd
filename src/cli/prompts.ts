import { z } from "zod";
import { parseFlags } from "./args.ts";
import { openHqStore } from "./capture.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd prompts list
       devd prompts purge [--session <id>] [--before <YYYY-MM-DD>] [--all]

list prints id, time, role, project and the first 80 characters of each stored owner prompt.
purge deletes rows and prints the count. Give --session and/or --before (both must match),
or --all for every row; --all takes no other flag. With no flag it refuses. Events stay.
Runs on HQ only.
`;

const PurgeFlags = z.strictObject({
  session: z.string().min(1).optional(),
  before: z.string().optional(),
  all: z.boolean().optional(),
});

/** UTC midnight of a `YYYY-MM-DD` date in ms; null when the text is not a real date. */
function utcMidnight(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const ms = Date.parse(`${text}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().startsWith(text) ? ms : null;
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return Array.from(flat).slice(0, 80).join("");
}

type Purge = { readonly session?: string; readonly before?: number };

/** The filter of `purge` from its arguments, or the refusal text. */
function purgeFilter(rest: readonly string[]): Purge | string {
  const flags = parseFlags(
    rest,
    { session: { type: "string" }, before: { type: "string" }, all: { type: "boolean" } },
    PurgeFlags,
  );
  if (!flags.ok) return flags.error;
  const f = flags.value;
  const filtered = f.session !== undefined || f.before !== undefined;
  if (f.all === true && filtered) return "--all takes no other flag";
  if (f.all !== true && !filtered) return "give --session, --before or --all";
  const ms = f.before === undefined ? undefined : utcMidnight(f.before);
  if (ms === null) return `--before is not a date (YYYY-MM-DD): ${f.before}`;
  return {
    ...(f.session === undefined ? {} : { session: f.session }),
    ...(ms === undefined ? {} : { before: ms }),
  };
}

/** `devd prompts list|purge`. */
export function promptsCommand(args: readonly string[], deps: CliDeps): number {
  const [verb, ...rest] = args;
  if (verb !== "list" && verb !== "purge") {
    deps.err(`devd prompts: expected list or purge\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (verb === "list" && rest.length > 0) {
    deps.err(`devd prompts list: takes no argument\n${USAGE}`);
    return EXIT_USAGE;
  }
  const filter = verb === "purge" ? purgeFilter(rest) : {};
  if (typeof filter === "string") {
    deps.err(`devd prompts purge: ${filter}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openHqStore(deps, `prompts ${verb}`);
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_FAIL;
  }
  try {
    if (verb === "list") {
      const lines = opened.store
        .listOwnerPrompts()
        .map(
          (r) =>
            `${r.id}  ${new Date(r.at).toISOString()}  ${r.role}  ${r.project}  ${oneLine(r.text)}`,
        );
      deps.out(lines.length === 0 ? "no prompts\n" : `${lines.join("\n")}\n`);
    } else {
      deps.out(`deleted ${opened.store.purgeOwnerPrompts(filter)}\n`);
    }
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}
