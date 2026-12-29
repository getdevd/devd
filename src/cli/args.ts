import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";

/**
 * True when the command line `args` is a help request and `line` is the command's refusal of
 * it: `--help` is the one option, at most one word is with it, and the command's own parser
 * refused `--help` as an unknown option. Any other line keeps its error.
 */
export function isHelpRequest(args: readonly string[], line: string): boolean {
  const rest = args.filter((a) => a !== "--help");
  return (
    rest.length === args.length - 1 &&
    rest.length <= 1 &&
    !rest.some((a) => a.startsWith("-")) &&
    /^devd [^:\n]+: Unknown option '--help'/.test(line)
  );
}

/**
 * Reads command-line flags, then parses them with a Zod schema: CLI input is a
 * boundary like any other. Unknown flags and positional arguments are refused.
 */
export function parseFlags<S extends z.ZodType>(
  args: readonly string[],
  options: ParseArgsOptionsConfig,
  schema: S,
): Result<z.output<S>, string> {
  let values: unknown;
  try {
    values = parseArgs({ args: [...args], options, strict: true, allowPositionals: false }).values;
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
  const parsed = schema.safeParse(values);
  return parsed.success ? ok(parsed.data) : err(z.prettifyError(parsed.error));
}

/**
 * Like parseFlags, but also takes positional arguments, parsed with their own schema
 * (a tuple fixes how many there are). Unknown flags are refused.
 */
export function parseCommand<F extends z.ZodType, P extends z.ZodType>(
  args: readonly string[],
  options: ParseArgsOptionsConfig,
  flagSchema: F,
  positionalSchema: P,
): Result<{ flags: z.output<F>; positionals: z.output<P> }, string> {
  let read: { values: unknown; positionals: string[] };
  try {
    read = parseArgs({ args: [...args], options, strict: true, allowPositionals: true });
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
  const flags = flagSchema.safeParse(read.values);
  if (!flags.success) return err(z.prettifyError(flags.error));
  const positionals = positionalSchema.safeParse(read.positionals);
  if (!positionals.success) return err(z.prettifyError(positionals.error));
  return ok({ flags: flags.data, positionals: positionals.data });
}
