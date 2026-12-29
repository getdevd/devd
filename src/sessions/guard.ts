import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { SessionRole } from "../core/store.ts";
import {
  classifyGcloud,
  type DeleteTarget,
  type GcloudClass,
  parseDeleteTargets,
  parseGcloud,
  unlisted,
} from "./gcloud-delete.ts";
import {
  resolveWord,
  type Scope,
  type Segment,
  type SimpleCommand,
  simpleCommands,
} from "./shell.ts";

export type Decision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string };

const ALLOW: Decision = { allow: true };
const deny = (reason: string): Decision => ({ allow: false, reason });

export type BashContext = {
  readonly role: SessionRole;
  /** The session's environment: a variable unset here is unset in the command. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** The branch checked out in `dir`, and the repo's default branch. Read only for a merge. */
  readonly branches: (dir: string) => Promise<{ current: string | null; default: string }>;
  /** The session card's text. Needed to check a cloud delete. */
  readonly readCardText?: () => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  /** The disks of a GCE instance. Needed to check `gcloud compute instances delete`. */
  readonly describeInstance?: (
    name: string,
    scope: { project?: string; zone?: string; account?: string; configuration?: string },
  ) => Promise<
    | { ok: true; disks: readonly { name: string; boot: boolean; autoDelete: boolean }[] }
    | { ok: false; error: string }
  >;
};

/** Git's options that come before the subcommand and take a value as the next word. */
const GIT_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

type GitCall = {
  readonly dir: string | null;
  readonly configs: readonly string[];
  readonly sub: string;
  readonly args: readonly string[];
};

/** Git's short options that take a value, either as the next word or attached (`-ck=v`). */
const GIT_SHORT_VALUE = /^-([Cc])(.*)$/;

/** One option before the subcommand and its value: `[-c, k=v]`, `[--git-dir, x]`, `[--bare, ""]`. */
function gitOption(
  words: readonly string[],
  i: number,
): { option: [string, string]; next: number } {
  const word = words[i] ?? "";
  const short = GIT_SHORT_VALUE.exec(word);
  if (short !== null && short[2] !== "")
    return { option: [`-${short[1]}`, short[2] ?? ""], next: i + 1 };
  if (GIT_VALUE_OPTIONS.has(word)) return { option: [word, words[i + 1] ?? ""], next: i + 2 };
  const eq = word.indexOf("=");
  if (word.startsWith("--") && eq > 0)
    return { option: [word.slice(0, eq), word.slice(eq + 1)], next: i + 1 };
  return { option: [word, ""], next: i + 1 };
}

/** Reads git's options before the subcommand: `-C <dir>`, `-c <key=value>` and the rest. */
function gitCall(words: readonly string[]): GitCall | null {
  const options: [string, string][] = [];
  let i = 1;
  while (i < words.length && (words[i] ?? "").startsWith("-")) {
    const read = gitOption(words, i);
    options.push(read.option);
    i = read.next;
  }
  const sub = words[i];
  if (sub === undefined) return null;
  // Each -C is taken relative to the one before it.
  const dirs = options.filter(([o]) => o === "-C").map(([, v]) => v);
  const dir = dirs.reduce<string | null>(
    (at, d) => (at === null || isAbsolute(d) ? d : join(at, d)),
    null,
  );
  const configs = options.flatMap(([o, v]) => (o === "-c" || o === "--config-env" ? [v] : []));
  return { dir, configs, sub, args: words.slice(i + 1) };
}

/** The long options that take a commit message; `--fil` is the shortest `--file`, as `--fi` is also `--fixup`. */
function isMessageOption(name: string): boolean {
  return (
    name !== "" && ("message".startsWith(name) || (name.length >= 3 && "file".startsWith(name)))
  );
}

/**
 * Where `-m` or `-F` sits in a short-option cluster, or -1. The cluster is read left to
 * right. `S` and `u` take the rest of the word as their value (a key id, a mode), so a
 * letter after them is not an option; `C`, `c` and `t` name a commit or file, never a
 * message here.
 */
function shortMessageAt(word: string): number {
  for (let k = 1; k < word.length; k++) {
    const ch = word[k] ?? "";
    if (ch === "m" || ch === "F") return k;
    if ("SuCct".includes(ch)) return -1;
  }
  return -1;
}

/**
 * The message option at `args[i]`, if it is one: the index of the next argument to read,
 * and what is left of the word to check (the options before `m` in a cluster such as `-nm`).
 */
function messageOption(
  args: readonly string[],
  i: number,
): { readonly next: number; readonly keep: string | null } | null {
  const word = args[i] ?? "";
  if (word.startsWith("--")) {
    const eq = word.indexOf("=");
    if (!isMessageOption(word.slice(2, eq < 0 ? undefined : eq))) return null;
    return { next: eq < 0 ? i + 2 : i + 1, keep: null };
  }
  const at = word.startsWith("-") ? shortMessageAt(word) : -1;
  if (at < 0) return null;
  return { next: at === word.length - 1 ? i + 2 : i + 1, keep: at > 1 ? word.slice(0, at) : null };
}

/**
 * The arguments of a `git commit` without its message. The value of `-m`, `-F` and their
 * long forms is text, not an option, so `--no-verify` or `core.hooksPath` inside it is
 * not checked as one.
 */
function withoutMessages(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; ) {
    const word = args[i] ?? "";
    if (word === "--") break;
    const message = messageOption(args, i);
    if (message === null) kept.push(word);
    else if (message.keep !== null) kept.push(message.keep);
    i = message === null ? i + 1 : message.next;
  }
  return kept;
}

function changesHooksPath(git: GitCall): boolean {
  const named = (s: string) => /core\.hookspath/i.test(s);
  if (git.configs.some(named)) return true;
  if (!git.args.some(named)) return false;
  const reads = ["--get", "--get-all", "--get-regexp", "get", "-l", "--list", "list"];
  return !(git.sub === "config" && git.args.some((a) => reads.includes(a)));
}

function skipsHooks(git: GitCall): boolean {
  if (git.args.includes("--no-verify")) return true;
  return git.sub === "commit" && git.args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a));
}

/** gh options that take the next word as their value. */
const GH_VALUE_OPTIONS = new Set(["-R", "--repo", "--hostname"]);

/** The words that are not options or option values. */
function ghPlainWords(words: readonly string[]): string[] {
  const plain: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i] ?? "";
    if (GH_VALUE_OPTIONS.has(w)) i++;
    else if (!w.startsWith("-")) plain.push(w);
  }
  return plain;
}

/** `gh pr create` or `gh pr merge`, with any options, and their values, between the words. */
function ghPr(words: readonly string[]): string | null {
  const plain = ghPlainWords(words);
  return plain[0] === "pr" && (plain[1] === "create" || plain[1] === "merge") ? plain[1] : null;
}

/**
 * Variables set so far in each shell, in execution order: a literal value, or null when
 * the value cannot be known.
 */
type Values = Map<string, string | null>;

/** What earlier commands in the same Bash call did that a later one depends on. */
type CallState = { readonly scopes: Map<number, Values>; checkedOut: string | null };

/**
 * The shell's values, made when its first command runs: a copy of the parent's values at
 * that point, with each one unknown in a child shell (see `Scope`).
 */
function valuesOf(scope: Scope, state: CallState): Values {
  const known = state.scopes.get(scope.id);
  if (known !== undefined) return known;
  const values: Values = new Map();
  if (scope.parent !== null)
    for (const [name, value] of valuesOf(scope.parent, state))
      values.set(name, scope.inherit === "copy" ? value : null);
  state.scopes.set(scope.id, values);
  return values;
}

/** A variable's value as the command sees it: its last assignment in the shell, else the session's. */
function variableValue(
  name: string,
  scope: Scope,
  state: CallState,
  ctx: BashContext,
): string | null {
  const assigned = valuesOf(scope, state);
  if (assigned.has(name)) return assigned.get(name) ?? null;
  return ctx.env[name] ?? null;
}

/**
 * rm with a variable that may be unset or empty is denied. Only a non-empty value the
 * session already has, a prior non-empty literal assignment, or `${v:?}` makes it safe.
 * An operand with a plus-expansion (or a minus-expansion with an empty default) is
 * denied unless its replacement is a non-empty literal.
 */
function checkRm(segment: Segment, lookup: (name: string) => string | null): Decision {
  if (segment.some((w) => w.risky))
    return deny(
      "rm with a plus-expansion, or a minus-expansion with an empty default, is denied unless its replacement is a non-empty literal",
    );
  for (const v of segment.flatMap((w) => w.vars)) {
    const value = lookup(v);
    if (value === null || value === "") return deny(`rm with the unset variable $${v} is denied`);
  }
  return ALLOW;
}

async function checkGit(call: GitCall, state: CallState, ctx: BashContext): Promise<Decision> {
  const git = call.sub === "commit" ? { ...call, args: withoutMessages(call.args) } : call;
  if (changesHooksPath(git)) return deny("changing core.hooksPath is denied");
  if (skipsHooks(git)) return deny("--no-verify is denied: the git hooks must run");
  if (git.sub === "push") return deny("git push is denied: devd ship pushes");
  if (git.sub === "checkout" || git.sub === "switch") {
    state.checkedOut = git.args.find((a) => !a.startsWith("-")) ?? state.checkedOut;
    return ALLOW;
  }
  if (git.sub !== "merge") return ALLOW;
  const branches = await ctx.branches(git.dir === null ? ctx.cwd : resolve(ctx.cwd, git.dir));
  return (state.checkedOut ?? branches.current) === branches.default
    ? deny(`merging into the default branch ${branches.default} is denied: devd ship merges`)
    : ALLOW;
}

const PLACEHOLDER = "\u0000";
const PLAIN_NAME = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const DISK_SETS: ReadonlySet<string> = new Set(["boot", "data", "all"]);

type DescribeScope = Parameters<NonNullable<BashContext["describeInstance"]>>[1];
type Disk = { readonly name: string; readonly boot: boolean; readonly autoDelete: boolean };
type DiskOption = { ok: true; values: ReadonlySet<string> } | { ok: false; text: string };

function diskOption(value: string | true | undefined): DiskOption {
  if (value === undefined) return { ok: true, values: new Set() };
  const text = value === true || value === "" ? "true" : value;
  return DISK_SETS.has(text) ? { ok: true, values: new Set([text]) } : { ok: false, text };
}

/** The disks an instance delete removes: auto-delete ones, plus --delete-disks, minus --keep-disks. */
function disksDeleted(
  disks: readonly Disk[],
  options: ReadonlyMap<string, string | true>,
): DeleteTarget[] | string {
  const del = diskOption(options.get("delete-disks"));
  const keep = diskOption(options.get("keep-disks"));
  if (!del.ok) return del.text;
  if (!keep.ok) return keep.text;
  const covers = (set: ReadonlySet<string>, d: Disk) =>
    set.has("all") || set.has(d.boot ? "boot" : "data");
  return disks
    .filter((d) => (d.autoDelete || covers(del.values, d)) && !covers(keep.values, d))
    .map((d): DeleteTarget => ({ kind: "gce-disk", name: d.name }));
}

const notListed = (tool: string, missing: readonly DeleteTarget[]): Decision =>
  deny(
    `${tool} delete denied: ${missing.map((t) => `${t.kind} ${t.name}`).join(", ")} not listed; add it to the card's ## Delete targets section`,
  );

const DELETE_KIND: Readonly<Record<string, DeleteTarget["kind"]>> = {
  "instances-delete": "gce-instance",
  "disks-delete": "gce-disk",
  "snapshots-delete": "gce-snapshot",
  "images-delete": "gce-image",
};

function describeScope(options: ReadonlyMap<string, string | true>): DescribeScope {
  const scope: DescribeScope = {};
  for (const key of [
    "project",
    "zone",
    "account",
    "configuration",
  ] satisfies (keyof DescribeScope)[]) {
    const v = options.get(key);
    if (typeof v === "string") scope[key] = v;
  }
  return scope;
}

/** Each instance's computed disks must be listed, as well as the instance. */
async function checkInstanceDisks(
  tool: string,
  names: readonly string[],
  targets: readonly DeleteTarget[],
  options: ReadonlyMap<string, string | true>,
  describe: NonNullable<BashContext["describeInstance"]>,
): Promise<Decision> {
  const scope = describeScope(options);
  for (const name of names) {
    const described = await describe(name, scope);
    if (!described.ok)
      return deny(`${tool} delete denied: cannot describe instance ${name}: ${described.error}`);
    const deleted = disksDeleted(described.disks, options);
    if (typeof deleted === "string") return deny(`unsupported disk option value: ${deleted}`);
    const lost = unlisted(targets, deleted);
    if (lost.length > 0) return notListed(tool, lost);
  }
  return ALLOW;
}

async function checkCheckedDelete(
  tool: string,
  cls: Extract<GcloudClass, { kind: "checked" }>,
  options: ReadonlyMap<string, string | true>,
  ctx: BashContext,
): Promise<Decision> {
  const { readCardText, describeInstance } = ctx;
  if (options.has("flags-file")) return deny(`${tool} --flags-file is denied for a delete`);
  if (readCardText === undefined)
    return deny(`${tool} delete denied: the delete-target guard is not available (no card reader)`);
  if (cls.command === "instances-delete" && describeInstance === undefined)
    return deny(
      `${tool} delete denied: the delete-target guard is not available (no instance reader)`,
    );
  const card = await readCardText();
  if (!card.ok) return deny(`${tool} delete denied: cannot read the card: ${card.error}`);
  const parsed = parseDeleteTargets(card.text);
  if (!parsed.ok) return deny(`${tool} delete denied: ${parsed.reason}`);
  const bad = cls.names.find((n) => n.length > 63 || !PLAIN_NAME.test(n));
  if (bad !== undefined) return deny(`not a plain resource name: ${bad}`);
  const kind = DELETE_KIND[cls.command] ?? "gce-instance";
  const missing = unlisted(
    parsed.targets,
    cls.names.map((name) => ({ kind, name })),
  );
  if (missing.length > 0) return notListed(tool, missing);
  if (cls.command !== "instances-delete" || describeInstance === undefined) return ALLOW;
  return checkInstanceDisks(tool, cls.names, parsed.targets, options, describeInstance);
}

/** A gcloud delete of a cloud resource is allowed only when the card lists the target. */
async function checkGcloud(
  tool: string,
  command: SimpleCommand,
  program: string,
  lookup: (name: string) => string | null,
  ctx: BashContext,
): Promise<Decision> {
  let unresolvedText: string | null = null;
  const words = [program];
  for (const w of command.words.slice(1)) {
    const text = resolveWord(w, lookup);
    if (text === null) unresolvedText ??= w.text || "a command substitution";
    // Keep the option name of `--flag=$UNSET`, so the word is not read as a positional.
    const eq = w.text.startsWith("-") ? w.text.indexOf("=") : -1;
    words.push(text ?? (eq >= 0 ? w.text.slice(0, eq + 1) + PLACEHOLDER : PLACEHOLDER));
  }
  const parsed = parseGcloud(words);
  const cls = classifyGcloud(parsed.positionals);
  if (
    unresolvedText !== null &&
    (cls.kind !== "other" || parsed.positionals.slice(0, 4).includes(PLACEHOLDER))
  )
    return deny(`${tool} word cannot be determined: ${unresolvedText}`);
  switch (cls.kind) {
    case "other":
      return ALLOW;
    case "auto-delete":
      return parsed.options.has("no-auto-delete")
        ? ALLOW
        : deny(`${tool} set-disk-auto-delete is denied unless it sets --no-auto-delete`);
    case "unsupported-delete":
      return deny(`cloud delete of ${cls.path} is not supported by the delete-target guard`);
    case "checked":
      return checkCheckedDelete(tool, cls, parsed.options, ctx);
  }
}

const PKILL_VALUE_FLAGS = new Set(["u", "U", "g", "G", "s", "t", "P", "T", "F", "r"]);
const PKILL_VALUE_LONG =
  /^--(signal|euid|pgroup|group|session|terminal|parent|uid|pidfile|ns|nslist|cgroup)$/;

/** How many words an option takes after itself, and whether it asks for the full command line. */
function pkillOption(w: string): { skip: number; full: boolean } {
  if (w === "--full") return { skip: 0, full: true };
  if (w.startsWith("--")) return { skip: PKILL_VALUE_LONG.test(w) ? 1 : 0, full: false };
  const flags = w.slice(1);
  return { skip: PKILL_VALUE_FLAGS.has(flags.slice(-1)) ? 1 : 0, full: flags.includes("f") };
}

/** The pattern of a pkill call that has the full-line flag, or null when there is none. */
function pkillPattern(words: string[]): string | null {
  let full = false;
  let pattern: string | null = null;
  for (let i = 1; i < words.length; i++) {
    const w = words[i] ?? "";
    if (w === "--") {
      pattern ??= words[i + 1] ?? null;
      break;
    }
    if (w.startsWith("-") && w.length > 1) {
      const option = pkillOption(w);
      full ||= option.full;
      i += option.skip;
    } else pattern ??= w;
  }
  return full ? pattern : null;
}

const POSIX_CLASSES: Record<string, string> = {
  alpha: "a-zA-Z",
  digit: "0-9",
  alnum: "a-zA-Z0-9",
  upper: "A-Z",
  lower: "a-z",
  space: " \\t\\n\\r\\f\\v",
  blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~",
  xdigit: "0-9A-Fa-f",
  cntrl: "\\x00-\\x1f\\x7f",
  print: "\\x20-\\x7e",
  graph: "\\x21-\\x7e",
};

const hex = (char: string): string => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;

/** The next item of a bracket expression: a class, a one-character element or a plain character. */
function bracketElement(rest: string): { text: string; length: number } | null {
  const inner = /^\[([:.=])(.+?)\1\]/.exec(rest);
  if (rest[0] !== "[" || !inner) {
    const c = rest[0] ?? "";
    return { text: c === "-" ? c : hex(c), length: 1 };
  }
  const [all, kind = "", name = ""] = inner;
  const text = kind === ":" ? POSIX_CLASSES[name] : name.length === 1 ? hex(name) : undefined;
  return text === undefined ? null : { text, length: all.length };
}

/**
 * One POSIX bracket expression, starting at the "[" at `start`, written for JavaScript.
 * It returns the text and the index after the closing "]", or null when pkill would reject it.
 * A collating symbol or equivalence class holds one character; glibc rejects a longer name.
 */
function bracketToJs(pattern: string, start: number): { text: string; end: number } | null {
  let out = "[";
  let i = start + 1;
  if (pattern[i] === "^") {
    out += "^";
    i++;
  }
  let first = true;
  while (i < pattern.length) {
    const c = pattern[i] ?? "";
    if (c === "]" && !first) return { text: `${out}]`, end: i + 1 };
    first = false;
    const element = bracketElement(pattern.slice(i));
    if (element === null) return null;
    out += element.text;
    i += element.length;
  }
  return null;
}

/** The extended regex written for JavaScript; null when pkill would reject it. */
function extendedToJs(pattern: string): string | null {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] ?? "";
    if (c === "\\") {
      const next = pattern[++i] ?? "";
      out += next === "<" || next === ">" ? "\\b" : `\\${next}`;
    } else if (c === "[") {
      const bracket = bracketToJs(pattern, i);
      if (bracket === null) return null;
      out += bracket.text;
      i = bracket.end - 1;
    } else out += c;
  }
  return out;
}

/** Whether the extended regex matches the text; null when it is not a valid regex. */
function extendedMatch(pattern: string, text: string): boolean | null {
  const js = extendedToJs(pattern);
  if (js === null) return null;
  try {
    return new RegExp(js).test(text);
  } catch {
    return null;
  }
}

/** A `pkill -f` pattern that matches the whole Bash command kills the shell that runs it. */
function checkPkill(words: string[], fullText: string): Decision {
  const pattern = pkillPattern(words);
  if (pattern === null) return ALLOW;
  if (extendedMatch(pattern, fullText) !== true) return ALLOW;
  if (pattern === "")
    return deny("pkill -f with an empty pattern matches every process, including this shell");
  const bracket = `[${pattern.slice(0, 1)}]${pattern.slice(1)}`;
  return deny(
    `pkill -f ${JSON.stringify(pattern)} matches this command and would kill its own shell; put the first letter in brackets: ${JSON.stringify(bracket)}`,
  );
}

/**
 * The one git call the TL may run: `git log` with no option before it, and no argument
 * that sets a config value (`-c`), writes a file (`--output`) or moves git's helpers
 * (`--exec-path`). Git takes a long option by any unique prefix, so each prefix counts.
 * A word whose value cannot be determined is denied, and so is an unquoted expansion,
 * which the shell splits into fields by an IFS the guard cannot know. A chained command is a separate
 * segment and is checked on its own.
 */
function isReadOnlyLog(values: readonly (string | null)[]): boolean {
  if (values[1] !== "log") return false;
  const args = values.slice(2);
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  if (args.includes(null)) return false;
  return options.every((a) => {
    if (a === "-c") return false;
    const name = /^--([^=]+)(=|$)/.exec(a ?? "")?.[1];
    return name === undefined || !["output", "exec-path"].some((o) => o.startsWith(name));
  });
}

function checkTlGit(
  program: string,
  rest: SimpleCommand["words"],
  lookup: (name: string) => string | null,
): Decision {
  const values = [program, ...rest.map((w) => resolveWord(w, lookup))];
  const split = rest.some((w) => w.splits);
  return !split && isReadOnlyLog(values)
    ? ALLOW
    : deny(
        "git is denied for the TL but git log; use devd sessions, devd card show <id> or devd messages <session>",
      );
}

async function checkSegment(
  command: SimpleCommand,
  state: CallState,
  ctx: BashContext,
  fullText: string,
): Promise<Decision> {
  const lookup = (name: string) => variableValue(name, command.scope, state, ctx);
  const [first, ...rest] = command.words;
  if (first === undefined) return ALLOW;
  const program = resolveWord(first, lookup);
  if (program === null)
    return deny(`the executable cannot be determined: ${first.text || "a command substitution"}`);
  const words = [program, ...rest.map((w) => w.text)];
  const resolved = [program, ...rest.map((w) => resolveWord(w, lookup) ?? w.text)];
  switch (basename(program)) {
    case "pkill":
      return checkPkill(resolved, fullText);
    case "rm":
      return checkRm(command.words, lookup);
    case "gh": {
      const pr = ghPr(words);
      return pr === null
        ? ALLOW
        : deny(`gh pr ${pr} is denied: devd ship opens and merges pull requests`);
    }
    case "git": {
      if (ctx.role === "tl") return checkTlGit(program, command.words.slice(1), lookup);
      const git = gitCall(words);
      return git === null ? ALLOW : checkGit(git, state, ctx);
    }
    default:
      // A pattern, not a string: the remote-boundary scan allows gcloud strings only in src/machines/.
      return /^gcloud$/.test(basename(program))
        ? checkGcloud(basename(program), command, program, lookup, ctx)
        : ALLOW;
  }
}

/**
 * The deny list for a Bash call: `git push`, a merge into the default branch, `gh pr
 * create` and `gh pr merge`, `--no-verify`, changing `core.hooksPath`, `rm` with an unset variable, and a command
 * whose executable cannot be determined. Agents never push or merge; `devd ship` does.
 * Every simple command in the call is checked, including those inside `$(...)`,
 * backticks, `( … )`, `sh -c` and `eval`, each before the variables it sets are recorded.
 */
export async function checkBash(command: string, ctx: BashContext): Promise<Decision> {
  const state: CallState = { scopes: new Map(), checkedOut: null };
  for (const simple of simpleCommands(command)) {
    const decision = await checkSegment(simple, state, ctx, command);
    if (!decision.allow) return decision;
    const assigned = valuesOf(simple.scope, state);
    for (const a of simple.assigns) assigned.set(a.name, a.value);
  }
  return ALLOW;
}

/** The path with every symlink in its existing part resolved; the rest is kept as written. */
function realPath(path: string): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return path;
    rest.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

/** The roots of `DEVD_WORKTREES`: a JSON array of absolute paths, or null when it is not one. */
function worktreeRoots(value: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  return parsed.every((p): p is string => typeof p === "string" && isAbsolute(p)) ? parsed : null;
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(realPath(resolve(root)), target);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

/**
 * An Engineer may edit and write files only inside its own worktree. A card of several repos
 * has one worktree per repo: `worktrees` (the text of `DEVD_WORKTREES`) then lists every root.
 */
export function checkEdit(
  path: string,
  ctx: {
    readonly role: SessionRole;
    readonly cwd: string;
    readonly worktree: string | null;
    readonly worktrees?: string | undefined;
    /** Extra absolute paths the project lets its Engineer write (`engineer_writable`). */
    readonly writable?: readonly string[] | undefined;
    /** Every project's `engineer_writable` paths: no other role may write there. */
    readonly reserved?: readonly string[] | undefined;
  },
): Decision {
  if (ctx.role !== "engineer") {
    const target = realPath(resolve(ctx.cwd, path));
    const hit = (ctx.reserved ?? []).find((root) => insideRoot(root, target));
    return hit === undefined
      ? ALLOW
      : deny(`${target} is in ${hit}, which only an Engineer may write`);
  }
  if (ctx.worktree === null)
    return deny("the session's worktree is not known, so no edit is allowed");
  const target = realPath(resolve(ctx.cwd, path));
  const gitFile = [ctx.worktree, ...(worktreeRoots(ctx.worktrees ?? "") ?? [])]
    .map((root) => join(realPath(resolve(root)), ".git").toLowerCase())
    .find((file) => file === target.toLowerCase());
  if (gitFile !== undefined)
    return deny(`${target} is the .git file of a worktree; it names the git folder devd reads`);
  if ((ctx.writable ?? []).some((root) => insideRoot(root, target))) return ALLOW;
  if (ctx.worktrees === undefined)
    return insideRoot(ctx.worktree, target)
      ? ALLOW
      : deny(`${target} is outside the worktree ${ctx.worktree}`);
  const roots = worktreeRoots(ctx.worktrees);
  if (roots === null)
    return deny("DEVD_WORKTREES is not a JSON array of absolute paths, so no edit is allowed");
  return roots.some((root) => insideRoot(root, target))
    ? ALLOW
    : deny(`${target} is outside the worktrees ${roots.join(", ")}`);
}
