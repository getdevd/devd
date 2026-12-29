import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { CardRef, cardRefSafe, LinearId, trackerId } from "../core/ids.ts";
import { ok, type Result } from "../core/result.ts";
import {
  describeStoreError,
  type FollowupClaimResult,
  type FollowupRow,
  STALE_FILING_MS,
  Store,
} from "../core/store.ts";
import {
  type CardError,
  type ConnectionConfig,
  cardProject,
  checkMilestoneExists,
  describeCardError,
  isSetupError,
  milestoneSetOf,
  type NewCardTarget,
  newCardTarget,
  type OpenConnection,
  openTlConnection,
  selectConnection,
  teamAndParent,
} from "../trackers/cards.ts";
import { describeTrackerError } from "../trackers/tracker.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { followupsOf } from "./followup-ledger.ts";
import { hqCallOf } from "./hq-call.ts";
import { sessionProject } from "./session-project.ts";

const USAGE = `usage: devd followup <subcommand> [--project <name>] [--json]

subcommands:
  add --card <id> <text>        record a deferred step on a card; prints its id
  list [--card <id>] [--open]   the project's follow-ups
  file <id> --type <bug|feature> --priority <urgent|high|medium|low> [--again] [--body-file <f>] [--title <t>] [--parent <id>]
                                create a tracker card from an open follow-up
  drop <id> --reason <text>     drop an open follow-up
`;

const OPTIONS: ParseArgsOptionsConfig = {
  project: { type: "string" },
  json: { type: "boolean" },
  card: { type: "string" },
  open: { type: "boolean" },
  reason: { type: "string" },
  again: { type: "boolean" },
  "body-file": { type: "string" },
  title: { type: "string" },
  type: { type: "string" },
  priority: { type: "string" },
  parent: { type: "string" },
};
/** A card title: one line of 1 to 200 characters, as `NewTitle` in `card.ts`. */
const NewTitle = z
  .string()
  .min(1)
  .max(200)
  .refine((t) => !/[\r\n]/.test(t), "the title must be one line");

const Flags = z.strictObject({
  project: z.string().min(1).optional(),
  json: z.boolean().optional(),
  card: CardRef.optional(),
  open: z.boolean().optional(),
  reason: z.string().optional(),
  again: z.boolean().optional(),
  "body-file": z.string().min(1).optional(),
  title: NewTitle.optional(),
  type: z.enum(["bug", "feature"]).optional(),
  priority: z.enum(["urgent", "high", "medium", "low"]).optional(),
  parent: LinearId.optional(),
});

const FollowupId = z
  .string()
  .regex(/^[1-9][0-9]*$/, "a follow-up id is a whole number")
  .transform(Number);

type Output = { readonly json: unknown; readonly text: string; readonly code?: number };
type Action = (
  store: Store,
  open: ConnectionConfig | OpenConnection,
  deps: CliDeps,
) => Output | Promise<Output>;
type Parsed = { readonly flags: z.infer<typeof Flags>; readonly action: Action };

/** Filing alone needs an authenticated tracker; ledger actions use config only. */
function trackerConnection(open: ConnectionConfig | OpenConnection): OpenConnection {
  if (!("tracker" in open)) throw new Error("filing needs a tracker connection");
  return open;
}

const line = (r: FollowupRow) => `${r.id}  ${r.status}  ${r.card_id}  ${r.text}`;

/** Refuses a flag the subcommand does not take. */
function only(flags: z.infer<typeof Flags>, allowed: readonly string[]): string | null {
  const extra = Object.entries(flags).find(
    ([k, v]) => v !== undefined && k !== "project" && k !== "json" && !allowed.includes(k),
  );
  return extra === undefined ? null : `unexpected flag --${extra[0]}`;
}

function parseAdd(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([z.string().trim().min(1)]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, ["card"]);
  if (bad !== null) return bad;
  if (flags.card === undefined) return "add needs --card <id>";
  const card = flags.card;
  const [text] = res.value.positionals;
  return {
    flags,
    action: async (store, { name: connection }, deps) => {
      const id = await followupsOf(deps, store).add(connection, card, text);
      return { json: { connection, id, card, text }, text: String(id) };
    },
  };
}

function parseList(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, ["card", "open"]);
  if (bad !== null) return bad;
  return {
    flags,
    action: async (store, { name: connection }, deps) => {
      const rows = await followupsOf(deps, store).list({
        connection,
        card: flags.card,
        openOnly: flags.open,
      });
      return {
        json: rows,
        text: rows.length === 0 ? "no follow-ups" : rows.map(line).join("\n"),
      };
    },
  };
}

function parseDrop(args: readonly string[]): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([FollowupId]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, ["reason"]);
  if (bad !== null) return bad;
  const reason = flags.reason?.trim() ?? "";
  if (reason === "") return "drop needs a non-empty --reason <text>";
  const [id] = res.value.positionals;
  return {
    flags,
    action: async (store, { name: connection }, deps) => {
      const done = await followupsOf(deps, store).drop(connection, id, reason);
      switch (done.kind) {
        case "dropped":
          return { json: { connection, id, dropped: true }, text: `dropped ${id}` };
        case "not-found":
          return {
            json: { connection, id, error: "not found" },
            text: `follow-up ${id} not found`,
            code: EXIT_FAIL,
          };
        case "being-filed":
          return {
            json: { connection, id, error: "being filed" },
            text: done.message,
            code: EXIT_FAIL,
          };
        case "not-open":
          return {
            json: { connection, id, error: "not open", status: done.status },
            text: `follow-up ${id} is ${done.status}, not open`,
            code: EXIT_FAIL,
          };
      }
    },
  };
}

type ClaimRefusal = Extract<FollowupClaimResult, { ok: false }>["refusal"];

function refusalText(id: number, refusal: ClaimRefusal): string {
  switch (refusal.kind) {
    case "not-found":
      return `follow-up ${id} not found`;
    case "filed":
      return `follow-up ${id} is already filed as ${refusal.filed_card ?? "a card"}`;
    case "dropped":
      return `follow-up ${id} is dropped`;
    case "filing-fresh":
      return `follow-up ${id} is being filed (started ${refusal.age_seconds} s ago); try again later`;
    case "filing-stale":
      return `follow-up ${id} has been filing for more than 10 minutes; the tracker may already hold the card. Check the tracker, then run "devd followup file ${id} --again --type <bug|feature> --priority <urgent|high|medium|low>" (a duplicate is possible) or "devd followup drop ${id} --reason <text>"`;
  }
}

/** The refusal a plain or `--again` claim would give for this row, or null when it can go on. */
function earlyRefusal(row: FollowupRow, now: number, again: boolean): ClaimRefusal | null {
  switch (row.status) {
    case "open":
      return null;
    case "filed":
      return { kind: "filed", filed_card: row.filed_card };
    case "dropped":
      return { kind: "dropped" };
    case "filing": {
      const age = now - (row.filing_started_at ?? now);
      const age_seconds = Math.floor(age / 1000);
      if (age <= STALE_FILING_MS) return { kind: "filing-fresh", age_seconds };
      return again ? null : { kind: "filing-stale", age_seconds };
    }
  }
}

/** The first non-blank line, trimmed, cut to 80 code points; null when every line is blank. */
function titleOf(text: string): string | null {
  const line = text.split("\n").find((l) => l.trim() !== "");
  return line === undefined ? null : Array.from(line.trim()).slice(0, 80).join("");
}

const fail = (connection: string, id: number, text: string): Output => ({
  json: { connection, id, error: text },
  text,
  code: EXIT_FAIL,
});

type Filing = {
  readonly row: FollowupRow;
  readonly token: string;
  readonly title: string;
  /** The card body; null keeps the follow-up text. */
  readonly body: string | null;
  readonly url: string;
  /** The source card's project and milestone: the new card takes both. */
  readonly project: string;
  readonly milestone: string | null;
  readonly kind: "bug" | "feature";
  readonly priority: "urgent" | "high" | "medium" | "low";
  /** Where the new card goes: the project's card settings. */
  readonly target: NewCardTarget;
};

/** Creates the card for a claimed row, then closes the row, or gives the claim back. */
async function createAndFinish(store: Store, open: OpenConnection, f: Filing): Promise<Output> {
  const connection = open.name;
  const id = f.row.id;
  const created = await open.tracker.createCard({
    title: f.title,
    description: `${f.body ?? f.row.text}\n\nSource: ${f.url}`,
    project: f.target.project,
    // The source card's milestone belongs to the source card's project.
    milestone: f.target.project === f.project ? f.milestone : null,
    kind: f.kind,
    priority: f.priority,
    ...teamAndParent(f.target),
  });
  if (!created.ok) {
    store.releaseFiling(connection, id, f.token);
    return fail(connection, id, open.redact(describeTrackerError(created.error)));
  }
  const filed = created.value;
  if (!store.finishFiling(connection, id, f.token, filed.id)) {
    return fail(
      connection,
      id,
      `card ${filed.id} was created but follow-up ${id} was claimed or closed by another run; the card may be a duplicate`,
    );
  }
  return {
    json: { connection, id, status: "filed", filed_card: filed.id, url: filed.url },
    text: `filed follow-up ${id} as ${filed.id} ${filed.url}`,
  };
}

/** The body file's text; usage errors name the path. */
function readBody(path: string, deps: CliDeps): string | { readonly error: string } {
  let text: string;
  try {
    if (deps.readFile === undefined && !statSync(path).isFile()) {
      return { error: `--body-file ${path}: not a file` };
    }
    text = (deps.readFile ?? ((p: string) => readFileSync(p, "utf8")))(path);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { error: `--body-file ${path}: cannot read it (${why})` };
  }
  return text.trim() === "" ? { error: `--body-file ${path}: the file is empty` } : text;
}

function parseFile(args: readonly string[], deps: CliDeps): Parsed | string {
  const res = parseCommand(args, OPTIONS, Flags, z.tuple([FollowupId]));
  if (!res.ok) return res.error;
  const { flags } = res.value;
  const bad = only(flags, ["again", "body-file", "title", "type", "priority", "parent"]);
  if (bad !== null) return bad;
  const { type: kind, priority } = flags;
  if (kind === undefined) {
    return "a follow-up card needs a type: give --type bug or --type feature";
  }
  if (priority === undefined) {
    return "a follow-up card needs a priority: give --priority urgent, high, medium or low";
  }
  const again = flags.again === true;
  let body: string | null = null;
  if (flags["body-file"] !== undefined) {
    const read = readBody(flags["body-file"], deps);
    if (typeof read !== "string") return read.error;
    body = read;
  }
  const [id] = res.value.positionals;
  return {
    flags,
    action: async (store, access, deps) => {
      const open = trackerConnection(access);
      const connection = open.name;
      const row = store.listFollowups({ connection }).find((r) => r.id === id);
      if (row === undefined) return fail(connection, id, `follow-up ${id} not found`);
      const early = earlyRefusal(row, deps.clock.now(), again);
      if (early !== null) return fail(connection, id, refusalText(id, early));
      const title = flags.title ?? titleOf(row.text);
      if (title === null) {
        return fail(connection, id, `follow-up ${id} has no text to use as a title`);
      }

      const src = await sourceOf(store, open, row.card_id, id);
      if ("error" in src) return fail(connection, id, src.error);

      const target = await newCardTarget(
        open,
        cardProject(open, src.project, src.project),
        flags.parent,
      );
      if (!target.ok) return fail(connection, id, describeCardError(target.error));

      const claim = store.claimFollowup(connection, id, again);
      if (!claim.ok) return fail(connection, id, refusalText(id, claim.refusal));

      return createAndFinish(store, open, {
        row,
        token: claim.token,
        title,
        body,
        url: src.url,
        project: src.project,
        milestone: src.milestone,
        kind,
        priority,
        target: target.value,
      });
    },
  };
}

/** The source card of a follow-up with the project and milestone its filing takes, or the refusal. */
async function sourceOf(
  store: Store,
  open: OpenConnection,
  cardId: string,
  id: number,
): Promise<{ url: string; project: string; milestone: string | null } | { error: string }> {
  const source = cardRefSafe(cardId);
  if (!source.success) return { error: `follow-up ${id} has a bad card id` };
  const card = await open.tracker.card(trackerId(source.data));
  if (!card.ok) return { error: open.redact(describeTrackerError(card.error)) };
  if (card.value.project === null)
    return { error: `source card ${source.data} has no project; set one first` };
  const named = await filingMilestone(store, open, card.value);
  if (!named.ok) return { error: open.redact(describeCardError(named.error)) };
  return { url: card.value.url, project: card.value.project, milestone: named.value };
}

/**
 * The milestone a filed follow-up gets: the first of the project's set, by its full tracker
 * name, else the source card's own.
 */
async function filingMilestone(
  store: Store,
  open: OpenConnection,
  card: { readonly project: string | null; readonly milestone: string | null },
): Promise<Result<string | null, CardError>> {
  const first = milestoneSetOf(store, open)[0];
  if (first === undefined || card.project === null) return ok(card.milestone);
  return checkMilestoneExists(open, card.project, first, true);
}

function parseSubcommand(name: string, args: readonly string[], deps: CliDeps): Parsed | string {
  switch (name) {
    case "add":
      return parseAdd(args);
    case "list":
      return parseList(args);
    case "drop":
      return parseDrop(args);
    case "file":
      return parseFile(args, deps);
    default:
      return `unknown subcommand "${name}"`;
  }
}

/** `devd followup add|list|file|drop`: deferred steps, kept per connection of the selected project. */
export async function followupCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [name, ...rest] = args;
  if (name === undefined) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const parsed = parseSubcommand(name, rest, deps);
  if (typeof parsed === "string") {
    deps.err(`devd followup: ${parsed}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (name === "file" && hqCallOf(deps) !== null) {
    deps.err("devd followup: devd followup file runs on HQ\n");
    return EXIT_FAIL;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const selected = sessionProject(config.value, home, deps, parsed.flags.project);
  if (selected.error !== undefined) {
    deps.err(`devd followup: ${selected.error}\n`);
    return EXIT_USAGE;
  }
  const open =
    name === "file"
      ? openTlConnection(config.value, selected.project, deps.env, home, deps.tracker)
      : selectConnection(config.value, selected.project);
  if (!open.ok) {
    deps.err(`devd followup: ${describeCardError(open.error)}\n`);
    return isSetupError(open.error) ? EXIT_USAGE : EXIT_FAIL;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd followup: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const res = await Promise.resolve(parsed.action(store.value, open.value, deps)).catch(
      (e: unknown): Output => ({
        json: null,
        text: e instanceof Error ? e.message : String(e),
        code: EXIT_FAIL,
      }),
    );
    if (res.code !== undefined) {
      deps.err(`devd followup: ${res.text}\n`);
      return res.code;
    }
    deps.out(parsed.flags.json === true ? `${JSON.stringify(res.json)}\n` : `${res.text}\n`);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
