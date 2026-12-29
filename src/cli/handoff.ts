import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { CardRef } from "../core/ids.ts";
import { describeStoreError, type EventRow, type SessionRow, Store } from "../core/store.ts";
import { usesCodexSession } from "../sessions/ref.ts";
import { contextOf } from "../tick/context-limit.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

/** Context tokens above which an Engineer's first review of a run is held, unless the config says otherwise. */
const DEFAULT_HANDOFF_CONTEXT_TOKENS = 100_000;

/** The longest notes file, in characters. */
const MAX_NOTES_CHARS = 8_000;

/** The headed sections that the notes hold, each not empty. */
const HANDOFF_SECTIONS: readonly string[] = [
  "Done",
  "Decisions and why",
  "Open",
  "Files changed",
  "Next commands",
];

const USAGE = "usage: devd handoff --card <id> --file <path>\n";

/** The conversation a session is in. */
const conversationOf = (row: SessionRow): string => row.conversation_id ?? row.session_id;

/**
 * The conversation this call runs in. A resume starts the new conversation before it records
 * the new `conversation_id` and `resumed_at`; while the row is still `gone`, the tick's
 * `engineer.conversation-start` names the conversation that is starting.
 */
function currentConversation(store: Store, row: SessionRow): string {
  if (row.status !== "gone") return conversationOf(row);
  const start = store.eventWhere(
    "engineer.conversation-start",
    { session: row.session_id },
    "newest",
  );
  return typeof start?.data.to === "string" ? start.data.to : conversationOf(row);
}

/** The session of this call when it is an Engineer of `card` that this rule may hand off; else null. */
function engineerOf(store: Store, env: CliDeps["env"], card: string): SessionRow | null {
  const id = env.DEVD_SESSION_ID;
  if (id === undefined || id === "") return null;
  const row = store.getSession(id);
  if (
    row === null ||
    row.role !== "engineer" ||
    row.verifier === true ||
    row.card_id !== card ||
    usesCodexSession(row)
  )
    return null;
  return row;
}

/**
 * The phase boundary: the first `devd review` of an Engineer's current conversation that would start a
 * review. Writes one `engineer.phase-boundary` event. Returns the text to print when the review
 * is held (the context is over the threshold and the card had no phase handoff yet), else null.
 * Any other caller, and any later call of the same conversation, writes nothing and is not held.
 */
export function holdAtBoundary(
  store: Store,
  config: Config,
  env: CliDeps["env"],
  card: string,
): string | null {
  const row = engineerOf(store, env, card);
  if (row === null) return null;
  const conversation = currentConversation(store, row);
  const last = store.eventWhere("engineer.phase-boundary", { session: row.session_id }, "newest");
  // One boundary per conversation. The run start is no guide: it is stale until a resume is recorded.
  if (last !== null && last.data.conversation === conversation) return null;
  const threshold = config.engineer?.handoff_context_tokens ?? DEFAULT_HANDOFF_CONTEXT_TOKENS;
  const tokens = contextOf(store, row) ?? 0;
  const held =
    threshold > 0 &&
    tokens > threshold &&
    !store
      .eventsOfKind("engineer.phase-boundary")
      .some((e) => e.data.card === card && e.data.held === true);
  store.appendEvent("engineer.phase-boundary", {
    card,
    session: row.session_id,
    conversation,
    context: tokens,
    threshold,
    held,
  });
  if (!held) return null;
  return `handoff: write the notes with devd handoff --card ${card} --file <path>, then end your turn; devd continues the card in a new conversation
required sections, each a heading with text under it: ${HANDOFF_SECTIONS.join(", ")}
the file is at most ${MAX_NOTES_CHARS} characters\n`;
}

/** The name of the first required section that is missing or empty in `text`; null when all are full. */
function missingSection(text: string): string | null {
  const body = new Map<string, string[]>();
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading !== null) {
      const name = heading[1] ?? "";
      open = HANDOFF_SECTIONS.includes(name) ? name : null;
      continue;
    }
    if (open !== null) body.set(open, [...(body.get(open) ?? []), line]);
  }
  return HANDOFF_SECTIONS.find((name) => (body.get(name) ?? []).join("").trim() === "") ?? null;
}

/** The session and its held boundary when `devd handoff` may take `file`; else the reason it refuses. */
function acceptable(
  store: Store,
  env: CliDeps["env"],
  card: string,
  file: string,
): { readonly row: SessionRow; readonly boundary: EventRow } | string {
  const row = engineerOf(store, env, card);
  const boundary =
    row === null
      ? undefined
      : store
          .eventsOfKind("engineer.phase-boundary")
          .findLast((e) => e.data.session === row.session_id && e.data.held === true);
  if (row === null || boundary === undefined || boundary.data.conversation !== conversationOf(row))
    return `this session has no held review of ${card}`;
  if (store.eventWhere("engineer.phase-handoff-ready", { card }, "newest") !== null)
    return `${card} already has its phase notes`;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return `cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (text.length > MAX_NOTES_CHARS)
    return `the file has ${text.length} characters; the limit is ${MAX_NOTES_CHARS}`;
  const missing = missingSection(text);
  return missing === null ? { row, boundary } : `section "${missing}" is missing or empty`;
}

/** `devd handoff --card <id> --file <path>`: stores the phase notes that a held review asked for. */
export async function handoffCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseFlags(
    args,
    { card: { type: "string" }, file: { type: "string" } },
    z.strictObject({ card: CardRef, file: z.string().min(1) }),
  );
  if (!parsed.ok) {
    deps.err(`devd handoff: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { card, file } = parsed.value;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd handoff: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  const store = opened.value;
  try {
    const checked = acceptable(store, deps.env, card, file);
    if (typeof checked === "string") {
      deps.err(`refused handoff: ${checked}\n`);
      return EXIT_USAGE;
    }
    const { row, boundary } = checked;
    const dir = join(home, "handoff", card);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${readdirSync(dir).length + 1}.md`);
    copyFileSync(file, path);
    store.appendEvent("engineer.phase-handoff-ready", {
      card,
      session: row.session_id,
      conversation: conversationOf(row),
      context: typeof boundary.data.context === "number" ? boundary.data.context : 0,
      path,
    });
    deps.out(`handoff accepted: end your turn; devd continues ${card} in a new conversation\n`);
    return EXIT_OK;
  } catch (e) {
    deps.err(`devd handoff: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  } finally {
    store.close();
  }
}
