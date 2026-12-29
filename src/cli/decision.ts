import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { chiefAlone, devdHome, loadConfig } from "../core/config.ts";
import {
  archiveRemoved,
  DECISIONS_MAX_BYTES,
  type DecisionChange,
  type DecisionFiles,
  decisionLine,
  isoSeconds,
  lockDecisions,
  logDecisionChange,
  parseDecisionLine,
  REAL_DECISION_FILES,
  type Removed,
  readDecisions,
  replaceDecisions,
  sendDecisionChanges,
  tagUntagged,
} from "../core/decisions.ts";
import { chiefWithoutPowers, mayActAs } from "../core/role-rank.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

export type { DecisionFiles } from "../core/decisions.ts";

const USAGE = `usage: devd decision add "<text>" [--until <YYYY-MM-DD>|<N>h|<N>d] [--replaces <id>]... [--scope <role>] | remove <id> | tag

Records or withdraws one standing decision of the owner in decisions.md in the devd home
directory. Only the owner or an EM session may run it.

  --until <when>    the decision ends then: a day (00:00 UTC), or hours or days from now.
                    The tick moves it to decisions-archive.md after that time.
  --replaces <id>   remove this decision in the same write as the add. Repeat for more ids.
  --scope <role>    the decision is for one role only: em, tl, engineer or planner.
                    With no scope it is shared by all roles.

  tag               give each line that has no decision tag one (shared, no end time).

Each removed line goes to decisions-archive.md. Each change is sent as a message to the EM
and to each running TL.
`;

const MAX_TEXT = 300;
const LOCK_TIMEOUT_MS = 10_000;
const ID_PATTERN = /^d-[0-9a-f]{8}$/;
const HOUR_MS = 3_600_000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const usage = (deps: CliDeps, why: string): number => {
  deps.err(`devd decision: ${why}\n${USAGE}`);
  return EXIT_USAGE;
};

const fail = (deps: CliDeps, why: string): number => {
  deps.err(`devd decision: ${why}\n`);
  return EXIT_FAIL;
};

/** The first problem with the text of an add, or null. */
function textProblem(text: string): string | null {
  if (text === "") return "usage: the text is empty";
  if (text.startsWith("-")) return "usage: the text starts with -";
  if (text.length > MAX_TEXT) return `usage: the text is over ${MAX_TEXT} characters`;
  if (/[\r\n\u2028\u2029]/.test(text)) return "usage: the text holds a line break";
  if (text.includes("(decision ")) return "usage: the text holds a decision tag";
  return null;
}

/** The end time of `--until` in ms, or the problem with the value. */
function untilOf(value: string, now: number): number | string {
  let at: number | null = null;
  const day = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (day !== null) {
    const ms = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    if (new Date(ms).toISOString().slice(0, 10) === value) at = ms;
  }
  const span = /^([1-9][0-9]{0,4})([hd])$/.exec(value);
  if (span !== null) at = now + Number(span[1]) * (span[2] === "d" ? 24 : 1) * HOUR_MS;
  if (at === null) return `usage: --until ${value} is not a day YYYY-MM-DD, <N>h or <N>d`;
  if (at <= now) return `usage: --until ${value} has passed`;
  return at;
}

type AddArgs = {
  readonly text: string;
  readonly until: string | null;
  readonly replaces: readonly string[];
  readonly scope: string | null;
};

const AddFlags = z.strictObject({
  until: z.string().optional(),
  scope: z.enum(["em", "tl", "engineer", "planner"]).optional(),
  replaces: z.array(z.string().regex(ID_PATTERN, "the id looks like d-0123abcd")).optional(),
});

/** The text and flags of an add, or the usage problem. Any other word that starts with - is refused. */
function parseAdd(rest: readonly string[], now: number): AddArgs | string {
  const parsed = parseCommand(
    rest,
    {
      until: { type: "string" },
      scope: { type: "string" },
      replaces: { type: "string", multiple: true },
    },
    AddFlags,
    z.tuple([z.string()]),
  );
  if (!parsed.ok) return `usage: ${parsed.error}`;
  const { until, replaces, scope } = parsed.value.flags;
  const at = until === undefined ? null : untilOf(until, now);
  if (typeof at === "string") return at;
  const text = parsed.value.positionals[0].trim();
  return (
    textProblem(text) ?? {
      text,
      until: at === null ? null : isoSeconds(at),
      replaces: [...new Set(replaces ?? [])],
      scope: scope ?? null,
    }
  );
}

/** `d-` plus 8 hex digits of the hash; the smallest n whose id is not in the file. */
function newId(now: number, text: string, file: string): string {
  for (let n = 0; ; n++) {
    const id = `d-${createHash("sha256").update(`${now}\n${text}\n${n}`).digest("hex").slice(0, 8)}`;
    if (!file.includes(id)) return id;
  }
}

/**
 * Sends the change messages through the store of the config, when it exists; a failure is only
 * a warning.
 */
function tell(changes: readonly DecisionChange[], deps: CliDeps): void {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err("devd decision: warning: the config cannot be read; no change message was sent\n");
    return;
  }
  const dbPath = config.value.db_path ?? join(home, "devd.db");
  // No store means no session that could read a message. Creating one here would race with
  // other devd processes that open the new file before it is migrated.
  if (!existsSync(dbPath)) return;
  const store = Store.openAt(dbPath, config.value, deps.clock);
  if (!store.ok) {
    deps.err(
      `devd decision: warning: no change message was sent: ${describeStoreError(store.error)}\n`,
    );
    return;
  }
  try {
    sendDecisionChanges(store.value, changes);
  } catch (e) {
    deps.err(`devd decision: warning: no change message was sent: ${errorText(e)}\n`);
  } finally {
    store.value.close();
  }
}

type Change = { readonly id: string; readonly text: string; readonly scope?: string | null };

/** What a change of the file does once the new text is written. */
type Written = {
  readonly removed: readonly (Removed & Change)[];
  readonly added: Change | null;
  readonly printed: string;
};

const warnLog = (failure: string | null, deps: CliDeps): void => {
  if (failure !== null) deps.err(`devd decision: warning: log: ${failure}\n`);
};

/**
 * Runs `change` on the file text while the lock is held, appends the removed lines to the
 * archive, then writes the new text. Then, still under the lock, it logs and sends the change
 * messages.
 */
async function withFile(
  path: string,
  deps: CliDeps,
  files: DecisionFiles,
  change: (
    old: string,
  ) =>
    | { readonly text: string; readonly written: Written; readonly tagged?: readonly string[] }
    | number,
): Promise<number> {
  mkdirSync(dirname(path), { recursive: true });
  const lock = await lockDecisions(path, deps.clock, LOCK_TIMEOUT_MS);
  if (!lock.ok) return fail(deps, lock.error);
  try {
    const old = readDecisions(path);
    if (!old.ok) return fail(deps, old.error);
    const changed = change(old.value);
    if (typeof changed === "number") return changed;
    const { removed, added, printed } = changed.written;
    const home = dirname(path);
    // The archive first: when it cannot be written, decisions.md keeps the lines.
    try {
      archiveRemoved(home, removed, deps.clock.now());
    } catch (e) {
      return fail(deps, `cannot write the archive, ${path} is unchanged: ${errorText(e)}`);
    }
    const failure = replaceDecisions(path, changed.text, files);
    if (failure !== null) return fail(deps, `cannot write ${path}: ${failure}`);
    for (const r of removed) warnLog(logDecisionChange(home, deps.clock, "remove", r.id), deps);
    if (added !== null) warnLog(logDecisionChange(home, deps.clock, "add", added.id), deps);
    for (const id of changed.tagged ?? [])
      warnLog(logDecisionChange(home, deps.clock, "add", id), deps);
    const changes: DecisionChange[] = removed.map((r) => ({
      op: "removed",
      id: r.id,
      text: r.text,
      reason: r.reason,
      scope: parseDecisionLine(r.line)?.scope ?? null,
    }));
    if (added !== null) changes.push({ op: "added", ...added });
    tell(changes, deps);
    deps.out(printed);
    return EXIT_OK;
  } finally {
    lock.value.release();
  }
}

/** The one line of each id, or the exit code of the refusal; `missing` refuses a missing id. */
function findLines(
  lines: readonly string[],
  ids: readonly string[],
  path: string,
  deps: CliDeps,
  missing: (id: string) => number,
): Map<string, { readonly index: number; readonly text: string }> | number {
  const found = new Map<string, { readonly index: number; readonly text: string }>();
  for (const id of ids) {
    const hits = lines.flatMap((l, index) => {
      const d = parseDecisionLine(l);
      return d?.id === id ? [{ index, text: d.text }] : [];
    });
    const [hit] = hits;
    if (hit === undefined) return missing(id);
    if (hits.length > 1)
      return fail(
        deps,
        `${hits.length} lines hold decision ${id} in ${path}; edit the file by hand`,
      );
    found.set(id, hit);
  }
  return found;
}

function add(a: AddArgs, path: string, deps: CliDeps, files: DecisionFiles): Promise<number> {
  return withFile(path, deps, files, (old) => {
    const lines = old.split("\n");
    const found = findLines(lines, a.replaces, path, deps, (id) =>
      usage(deps, `usage: --replaces ${id}: no decision ${id} in ${path}`),
    );
    if (typeof found === "number") return found;
    const now = deps.clock.now();
    const id = newId(now, a.text, old);
    const date = new Date(now).toISOString().slice(0, 10);
    const drop = new Set([...found.values()].map((h) => h.index));
    const base = lines.filter((_, i) => !drop.has(i)).join("\n");
    const line = `${decisionLine(a.text, id, date, a.until, a.scope)}\n`;
    const next = `${base}${base === "" || base.endsWith("\n") ? "" : "\n"}${line}`;
    const bytes = Buffer.byteLength(next);
    if (bytes > DECISIONS_MAX_BYTES)
      return fail(
        deps,
        `decisions.md would have ${bytes} bytes, over the limit of ${DECISIONS_MAX_BYTES}; remove a decision first`,
      );
    const removed = [...found].map(([rid, h]) => ({
      id: rid,
      text: h.text,
      line: lines[h.index] ?? "",
      reason: `replaced by ${id}`,
    }));
    const printed = [
      ...removed.map((r) => `removed ${r.id}: ${r.text}\n`),
      `added ${id}: ${a.text}${a.until === null ? "" : ` (until ${a.until})`}${a.scope === null ? "" : ` (scope ${a.scope})`}\n`,
    ].join("");
    return {
      text: next,
      written: { removed, added: { id, text: a.text, scope: a.scope }, printed },
    };
  });
}

function tag(path: string, deps: CliDeps, files: DecisionFiles): Promise<number> {
  return withFile(path, deps, files, (old) => {
    const now = deps.clock.now();
    const date = new Date(now).toISOString().slice(0, 10);
    const done = tagUntagged(old, date, (text, file) => newId(now, text, file));
    const bytes = Buffer.byteLength(done.text);
    if (bytes > DECISIONS_MAX_BYTES)
      return fail(
        deps,
        `decisions.md would have ${bytes} bytes, over the limit of ${DECISIONS_MAX_BYTES}`,
      );
    return {
      text: done.text,
      written: {
        removed: [],
        added: null,
        printed: `tagged ${done.tagged.length} lines\n${done.tagged.map((t) => `${t.id}: ${t.text}\n`).join("")}`,
      },
      tagged: done.tagged.map((t) => t.id),
    };
  });
}

function remove(id: string, path: string, deps: CliDeps, files: DecisionFiles): Promise<number> {
  return withFile(path, deps, files, (old) => {
    const lines = old.split("\n");
    const found = findLines(lines, [id], path, deps, () =>
      fail(deps, `no decision ${id} in ${path}`),
    );
    if (typeof found === "number") return found;
    const hit = found.get(id);
    if (hit === undefined) return fail(deps, `no decision ${id} in ${path}`);
    const removed = [{ id, text: hit.text, line: lines[hit.index] ?? "", reason: "remove" }];
    return {
      text: lines.filter((_, i) => i !== hit.index).join("\n"),
      written: { removed, added: null, printed: `removed ${id}: ${hit.text}\n` },
    };
  });
}

/** An EM may; with the operator split on, the session at em is the chief of staff and may not. */
function mayChangeDecisions(deps: CliDeps): boolean {
  const role = deps.env.DEVD_ROLE;
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  const operatorOn = loaded.ok && loaded.value.operator?.enabled === true;
  const alone = loaded.ok && chiefAlone(loaded.value);
  return mayActAs(role, "em") && !chiefWithoutPowers(role, operatorOn, alone);
}

/** The logic of `devd decision`, over the file steps `files`. */
export async function decisionWith(
  args: readonly string[],
  deps: CliDeps,
  files: DecisionFiles = REAL_DECISION_FILES,
): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== "add" && sub !== "remove" && sub !== "tag")
    return usage(deps, "usage: add, remove or tag");
  const owner = (deps.env.DEVD_SESSION_ID ?? "") === "";
  if (!owner && !mayChangeDecisions(deps))
    return fail(deps, "only the owner or an EM session may change decisions.md");
  const path = join(devdHome(deps.env), "decisions.md");
  if (sub === "tag")
    return rest.length === 0 ? tag(path, deps, files) : usage(deps, "usage: tag takes no argument");
  if (sub === "remove") {
    const [arg] = rest;
    if (arg === undefined || rest.length !== 1)
      return usage(deps, "usage: remove needs exactly one id");
    if (!ID_PATTERN.test(arg)) return usage(deps, "usage: the id looks like d-0123abcd");
    return remove(arg, path, deps, files);
  }
  const parsed = parseAdd(rest, deps.clock.now());
  if (typeof parsed === "string") return usage(deps, parsed);
  return add(parsed, path, deps, files);
}

export function decisionCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  return decisionWith(args, deps);
}
