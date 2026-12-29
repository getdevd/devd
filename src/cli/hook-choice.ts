import { join } from "node:path";
import { z } from "zod";
import { devdHome, loadConfig } from "../core/config.ts";
import { meetOwnerNeed, needReplyWords, unmetOwnerNeeds } from "../core/owner-need.ts";
import { Store } from "../core/store.ts";
import type { Decision } from "../sessions/guard.ts";
import type { CliDeps } from "./deps.ts";

/** The tool of the owner's choice pop-up. */
const CHOICE_TOOL = "AskUserQuestion";

/** The prefix of `metadata.source` that ties a pop-up to one owner need. */
const NEED_SOURCE = /^need:(\d+)$/;

const ToolInput = z.looseObject({
  metadata: z.looseObject({ source: z.string().optional() }).optional(),
  questions: z.array(z.unknown()).optional(),
});

/** What Claude Code returns for the pop-up: the owner's answer to each question, by question text. */
const ToolResponse = z.looseObject({
  answers: z.record(z.string(), z.string()).optional(),
});

/** The part of the PostToolUse input that holds the tool's response. */
const Envelope = z.looseObject({
  tool_name: z.string().optional(),
  tool_input: z.unknown(),
  tool_response: z.unknown(),
});

/** The need id a pop-up names in `tool_input.metadata.source`, or null. */
function needIdOf(toolInput: unknown): number | null {
  const parsed = ToolInput.safeParse(toolInput);
  const match = NEED_SOURCE.exec(parsed.success ? (parsed.data.metadata?.source ?? "") : "");
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** The owner's answer when the pop-up held one question and one answer came back; else null. */
function answerOf(toolInput: unknown, toolResponse: unknown): string | null {
  const questions = ToolInput.safeParse(toolInput);
  const response = ToolResponse.safeParse(toolResponse);
  if (!questions.success || !response.success) return null;
  if (questions.data.questions?.length !== 1) return null;
  const answers = Object.values(response.data.answers ?? {});
  const [only] = answers;
  return answers.length === 1 && only !== undefined && only.trim() !== "" ? only.trim() : null;
}

/** The need id and the owner's answer in one PostToolUse input of the pop-up; null when it is not one. */
function choiceOf(raw: string): { readonly id: number; readonly answer: string } | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const envelope = Envelope.safeParse(json);
  if (!envelope.success || envelope.data.tool_name !== CHOICE_TOOL) return null;
  const id = needIdOf(envelope.data.tool_input);
  const answer = answerOf(envelope.data.tool_input, envelope.data.tool_response);
  return id === null || answer === null ? null : { id, answer };
}

/**
 * The PostToolUse hook for the choice pop-up. For an EM session whose pop-up names an unmet
 * need (`metadata.source` is `need:<id>`), an answer that is one of the need's reply words
 * meets the need; any other answer is recorded and the need stays unmet. Anything else does
 * nothing. It never fails: the EM's turn goes on whatever happens here.
 */
export async function choiceHook(deps: CliDeps): Promise<void> {
  const sessionId = deps.env.DEVD_SESSION_ID ?? "";
  const choice = choiceOf(await deps.readStdin());
  if (sessionId === "" || choice === null) return;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const path = (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db");
  const opened = Store.openAt(path, config.ok ? config.value : undefined, deps.clock);
  if (!opened.ok) return;
  const store = opened.value;
  try {
    if (store.getSession(sessionId)?.role !== "em") return;
    const need = unmetOwnerNeeds(store).find((n) => n.id === choice.id);
    if (need === undefined) return;
    if (needReplyWords(need).includes(choice.answer.toLowerCase()))
      meetOwnerNeed(store, need.id, "owner");
    else
      store.appendEvent("owner_need.answered", {
        need: need.id,
        card: need.card,
        answer: choice.answer,
      });
  } finally {
    store.close();
  }
}

/** A `devd` command word in text: the EM may not offer the owner a command to run. */
const DEVD_COMMAND = /(^|[^A-Za-z0-9_-])devd\s/i;

/** The text of every question, header, option label and option description of a pop-up. */
function popupTexts(toolInput: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) walk(x);
  };
  walk(toolInput);
  return out;
}

/**
 * The PreToolUse rule for the choice pop-up: an EM's pop-up whose text holds a `devd ` command
 * is denied. The owner never types or runs a devd command.
 */
export function choiceDecision(
  tool: string | undefined,
  toolInput: unknown,
  role: string | undefined,
): Decision {
  if (tool !== CHOICE_TOOL || role !== "em") return { allow: true };
  return popupTexts(toolInput).some((t) => DEVD_COMMAND.test(t))
    ? {
        allow: false,
        reason:
          "the owner never runs a devd command; ask with plain words and options that name a reply word",
      }
    : { allow: true };
}
