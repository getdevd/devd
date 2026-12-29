import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import { EM_PERSONA_DEFAULT } from "../sessions/roles.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = "usage: devd em set <field> <value> | undo\n";
const FIELD = z.enum(["name", "pronouns", "voice"]);
const POSITIONALS = z.tuple([FIELD, z.string()]);
const DEFAULT_NAME = "Kai";
const DEFAULT_PRONOUNS = "they/them";
const DEFAULT_PREFIX = `Your name is ${DEFAULT_NAME}. Use ${DEFAULT_PRONOUNS} for yourself. `;
const DEFAULT_VOICE = EM_PERSONA_DEFAULT.slice(DEFAULT_PREFIX.length);
const MAX_VALUE = 300;

const Common = {
  seq: z.number().int().positive(),
  at: z.number().finite(),
  field: FIELD,
  old: z.string(),
  new: z.string(),
};
const SetEntry = z.strictObject(Common);
const UndoEntry = z.strictObject({ ...Common, undo: z.number().int().positive() });
type SetEntry = z.output<typeof SetEntry>;
type UndoEntry = z.output<typeof UndoEntry>;
type Entry = SetEntry | UndoEntry;
type ParsedLog = { readonly entries: Entry[]; readonly needsLeadingNewline: boolean };
type Field = z.output<typeof FIELD>;
type State = Record<Field, string>;

/** Narrow file seam keeps the log-first failure order directly testable. */
export type EmFiles = {
  readonly mkdir: (path: string) => void;
  readonly read: (path: string) => string;
  readonly append: (path: string, text: string) => void;
  readonly write: (path: string, text: string) => void;
};

const REAL_FILES: EmFiles = {
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  read: (path) => readFileSync(path, "utf8"),
  append: (path, text) => appendFileSync(path, text),
  write: (path, text) => writeFileSync(path, text),
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function usage(deps: CliDeps): number {
  deps.err(`devd em: ${USAGE}`);
  return EXIT_USAGE;
}

function failure(deps: CliDeps, message: string): number {
  deps.err(`devd em: ${message}\n`);
  return EXIT_FAIL;
}

function initialState(): State {
  return { name: DEFAULT_NAME, pronouns: DEFAULT_PRONOUNS, voice: DEFAULT_VOICE };
}

function isUndo(entry: Entry): entry is UndoEntry {
  return "undo" in entry;
}

function parseEntry(line: string): Entry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const set = SetEntry.safeParse(parsed);
  if (set.success) return set.data;
  const undo = UndoEntry.safeParse(parsed);
  return undo.success ? undo.data : null;
}

function recordEntry(
  entry: Entry,
  expectedSeq: number,
  sets: Map<number, SetEntry>,
  undone: Set<number>,
): boolean {
  if (entry.seq !== expectedSeq) return false;
  if (!isUndo(entry)) {
    sets.set(entry.seq, entry);
    return true;
  }
  const target = sets.get(entry.undo);
  if (
    target === undefined ||
    entry.undo >= entry.seq ||
    undone.has(entry.undo) ||
    target.field !== entry.field
  )
    return false;
  undone.add(entry.undo);
  return true;
}

function readEntries(path: string, files: EmFiles): ParsedLog | null {
  let text: string;
  try {
    text = files.read(path);
  } catch (error) {
    if (isMissing(error)) return { entries: [], needsLeadingNewline: false };
    throw error;
  }
  if (text === "") return { entries: [], needsLeadingNewline: false };
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const entries: Entry[] = [];
  const sets = new Map<number, SetEntry>();
  const undone = new Set<number>();
  for (const [index, line] of lines.entries()) {
    const entry = parseEntry(line);
    if (entry === null || !recordEntry(entry, index + 1, sets, undone)) return null;
    entries.push(entry);
  }
  return { entries, needsLeadingNewline: !text.endsWith("\n") };
}

function replay(entries: readonly Entry[]): State {
  const state = initialState();
  for (const entry of entries) state[entry.field] = entry.new;
  return state;
}

function currentUndo(entries: readonly Entry[]): SetEntry | null {
  const undone = new Set(entries.filter(isUndo).map((entry) => entry.undo));
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry !== undefined && !isUndo(entry) && !undone.has(entry.seq)) return entry;
  }
  return null;
}

function personaText(state: State): string {
  return `Your name is ${state.name}. Use ${state.pronouns} for yourself. ${state.voice}\n`;
}

function writeChange(
  deps: CliDeps,
  files: EmFiles,
  home: string,
  logPath: string,
  personaPath: string,
  entry: Entry,
  state: State,
  needsLeadingNewline: boolean,
): number {
  try {
    files.mkdir(home);
    files.append(logPath, `${needsLeadingNewline ? "\n" : ""}${JSON.stringify(entry)}\n`);
  } catch (error) {
    return failure(deps, `could not write em-settings.log.jsonl: ${errorText(error)}`);
  }
  try {
    files.write(personaPath, personaText(state));
  } catch (error) {
    return failure(deps, `could not write em-persona.md: ${errorText(error)}`);
  }
  return EXIT_OK;
}

type Action =
  | { readonly kind: "set"; readonly field: Field; readonly value: string }
  | { readonly kind: "undo" };
type Context = {
  readonly home: string;
  readonly logPath: string;
  readonly personaPath: string;
  readonly entries: Entry[];
  readonly state: State;
  readonly seq: number;
  readonly needsLeadingNewline: boolean;
};
type LoadResult = Context | { readonly error: string };

function parseAction(args: readonly string[]): Action | null {
  const [verb, ...rest] = args;
  if (verb === "undo") return rest.length === 0 ? { kind: "undo" } : null;
  if (verb !== "set") return null;
  const parsed = parseCommand(rest, {}, z.strictObject({}), POSITIONALS);
  if (!parsed.ok) return null;
  const [field, raw] = parsed.value.positionals;
  if (/[\r\n\u2028\u2029]/.test(raw)) return null;
  const value = raw.trim();
  return value.length > 0 && value.length <= MAX_VALUE ? { kind: "set", field, value } : null;
}

function loadContext(deps: CliDeps, files: EmFiles): LoadResult {
  const home = devdHome(deps.env);
  const logPath = join(home, "em-settings.log.jsonl");
  const personaPath = join(home, "em-persona.md");
  let log: ParsedLog | null;
  try {
    log = readEntries(logPath, files);
  } catch {
    return { error: "could not read em-settings.log.jsonl" };
  }
  if (log === null) return { error: "em-settings.log.jsonl is not valid" };
  return {
    home,
    logPath,
    personaPath,
    entries: log.entries,
    state: replay(log.entries),
    seq: log.entries.length + 1,
    needsLeadingNewline: log.needsLeadingNewline,
  };
}

function setValue(
  action: Extract<Action, { kind: "set" }>,
  context: Context,
  deps: CliDeps,
  files: EmFiles,
): number {
  const { field, value } = action;
  const old = context.state[field];
  if (old === value) {
    deps.out(`em ${field} unchanged: ${old}\n`);
    return EXIT_OK;
  }
  const entry: SetEntry = { seq: context.seq, at: deps.clock.now(), field, old, new: value };
  context.state[field] = value;
  const result = writeChange(
    deps,
    files,
    context.home,
    context.logPath,
    context.personaPath,
    entry,
    context.state,
    context.needsLeadingNewline,
  );
  if (result === EXIT_OK) deps.out(`em ${field} set: ${old} -> ${value}\n`);
  return result;
}

function undoValue(context: Context, deps: CliDeps, files: EmFiles): number {
  const latest = currentUndo(context.entries);
  if (latest === null) {
    deps.err("devd em undo: nothing to undo\n");
    return EXIT_FAIL;
  }
  const old = context.state[latest.field];
  const restored = latest.old;
  const entry: UndoEntry = {
    seq: context.seq,
    at: deps.clock.now(),
    field: latest.field,
    old,
    new: restored,
    undo: latest.seq,
  };
  context.state[latest.field] = restored;
  const result = writeChange(
    deps,
    files,
    context.home,
    context.logPath,
    context.personaPath,
    entry,
    context.state,
    context.needsLeadingNewline,
  );
  if (result === EXIT_OK) deps.out(`em ${latest.field} undone: ${old} -> ${restored}\n`);
  return result;
}

/** The EM's name, pronouns and voice, rebuilt from an append-only change log. */
export function emCommand(
  args: readonly string[],
  deps: CliDeps,
  files: EmFiles = REAL_FILES,
): number {
  if (deps.env.DEVD_ROLE !== "em")
    return failure(deps, "only an EM session may change the EM settings");
  const action = parseAction(args);
  if (action === null) return usage(deps);
  const context = loadContext(deps, files);
  if ("error" in context) return failure(deps, context.error);
  return action.kind === "set"
    ? setValue(action, context, deps, files)
    : undoValue(context, deps, files);
}
