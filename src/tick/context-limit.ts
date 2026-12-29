import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { engineerName, storedKey } from "../core/ids.ts";
import type { SessionRow, Store } from "../core/store.ts";
import {
  CONTEXT_LIMIT_REASON,
  describeLifecycleError,
  heldResumeRefusal,
  prepareResume,
  resumeSessionLocked,
  type StopRule,
  stopSessionLocked,
} from "../sessions/lifecycle.ts";
import { usesCodexSession } from "../sessions/ref.ts";
import { cardLabel } from "./card-label.ts";
import { toolFree } from "./finish.ts";
import { recordAct, recordError, type TickCtx } from "./pass.ts";

/** Seconds a session must be quiet before the tick ends its conversation after the notes. */
const HANDOFF_QUIET_S = 10;

/** Context tokens of the latest turn above which an Engineer is stopped, unless the config says otherwise. */
const DEFAULT_MAX_CONTEXT_TOKENS = 400_000;

/** Most restarts of a card after a context-limit stop; the next stop is left to the team lead. */
const MAX_CONTEXT_RESTARTS = 2;

/**
 * The stop of `session`, waited for to its end. The follow-up of both stops here needs the
 * result: a stop that detached would land later, with no event and no new conversation.
 */
function stopAndWait(ctx: TickCtx, session: string, rule: StopRule) {
  const stop = () => stopSessionLocked(session, ctx.life, "stop", "tick", "tick", rule);
  return ctx.calls === undefined ? stop() : ctx.calls.waitingForStop(stop);
}

/**
 * Rule: stops each running Engineer whose latest counted turn held more than
 * `engineer.max_context_tokens` of context (input, cache read and cache write tokens). Earlier
 * turns do not count, and neither do turns from before the latest start or resume, so a
 * resumed Engineer is checked on its own turns. A stopped session is not running, so one stop
 * sends one message. The check reads the usage log only; no model is asked to compact. 0 turns
 * the rule off. After the stop the tick resumes the Engineer, which starts a new conversation
 * in the same worktree, and writes `engineer.context-restart`. A card that has had
 * `MAX_CONTEXT_RESTARTS` restarts, a Codex Engineer and a restart that fails are left to the
 * team lead with a message.
 */
export async function stopContextLimit(ctx: TickCtx, project: string): Promise<void> {
  await handOffPhases(ctx, project);
  const limit = ctx.config.engineer?.max_context_tokens ?? DEFAULT_MAX_CONTEXT_TOKENS;
  if (limit <= 0) return;
  for (const row of ctx.store.runningSessions().filter((r) => r.verifier !== true)) {
    const card = row.card_id;
    if (
      row.role !== "engineer" ||
      row.project !== project ||
      card === null ||
      heldRestart(ctx, row)
    )
      continue;
    const tokens = latestContext(ctx, row);
    if (tokens === null || tokens <= limit) continue;
    const bound = restartsOf(ctx, card) >= MAX_CONTEXT_RESTARTS;
    try {
      const stopped = await stopAndWait(ctx, row.session_id, {
        name: "context-limit",
        why: `context of ${tokens} tokens is over the limit of ${limit}`,
      });
      if (!stopped.ok) {
        recordError(ctx, project, card, "stop", `stop failed: ${stopped.error.kind}`);
        continue;
      }
      recordStop(ctx, row, tokens, limit);
      await restartOrTell(ctx, project, row, { tokens, limit, bound });
      recordAct(ctx, project, {
        key: `context-limit:${row.session_id}`,
        card,
        session: row.session_id,
        action: "stop",
      });
    } catch (e) {
      recordError(ctx, project, card, "stop", e);
    }
  }
}

/**
 * True when a restart of `row` would be refused by a held provider. Both rules ask before the
 * stop, and leave the session running until the first pass after the hold: a stop with no
 * restart behind it would leave the session stopped.
 */
function heldRestart(ctx: TickCtx, row: SessionRow): boolean {
  return !usesCodexSession(row) && heldResumeRefusal(row, ctx.life) !== null;
}

/** The old and new conversation ids of a resume, or why it did not start. */
type Moved = { readonly from: string; readonly to: string } | { readonly why: string };

/** Resumes the stopped Engineer as a new conversation with `message`. */
async function restart(ctx: TickCtx, sessionId: string, message: string): Promise<Moved> {
  const before = ctx.store.getSession(sessionId);
  if (before === null) return { why: "the session is unknown" };
  try {
    // The caller read the hold before it stopped the session: a hold stored since does not refuse.
    const prepared = await prepareResume(before, ctx.life, undefined, undefined, true);
    if (prepared.refusal !== null) return { why: prepared.refusal };
    // The new conversation can run its first review before the resume is recorded: name it first.
    const conversation = crypto.randomUUID();
    ctx.store.appendEvent("engineer.conversation-start", {
      session: sessionId,
      to: conversation,
    });
    const res = await resumeSessionLocked(
      {
        session: sessionId,
        message,
        env: ctx.env,
        exact: true,
        tickRule: "context-limit",
        conversation,
      },
      ctx.life,
      sessionId,
      false,
      prepared,
    );
    if (!res.ok) return { why: describeLifecycleError(res.error) };
  } catch (e) {
    // A runner that fails to launch is a failed resume: the team lead is told, as for a refusal.
    return { why: e instanceof Error ? e.message : String(e) };
  }
  const after = ctx.store.getSession(sessionId);
  return {
    from: before.conversation_id ?? before.session_id,
    to: after?.conversation_id ?? before.session_id,
  };
}

/** Resumes the stopped Engineer as a new conversation and records `engineer.context-restart`. */
async function restartForLimit(
  ctx: TickCtx,
  sessionId: string,
  tokens: number,
  limit: number,
): Promise<boolean> {
  const moved = await restart(
    ctx,
    sessionId,
    `devd: your last conversation reached ${tokens} tokens of context, over the limit of ${limit}, and was stopped. Continue the card in this new conversation.`,
  );
  if ("why" in moved) return false;
  ctx.store.appendEvent("engineer.context-restart", {
    card: ctx.store.getSession(sessionId)?.card_id ?? null,
    session: sessionId,
    ...moved,
  });
  return true;
}

/** The context tokens of the session's latest turn of its current run; null with no such turn. */
function latestContext(ctx: TickCtx, row: SessionRow): number | null {
  return contextOf(ctx.store, row);
}

/** `latestContext` for a reader that holds only the store. */
export function contextOf(store: Store, row: SessionRow): number | null {
  const attemptStart = Math.max(row.started_at, row.resumed_at ?? 0);
  const last = store
    .sessionTurns(row.session_id)
    .filter((t) => t.at >= attemptStart)
    .at(-1);
  return last === undefined
    ? null
    : last.input_tokens + last.cache_read_tokens + last.cache_creation_tokens;
}

/** How many times the tick has restarted the card's Engineer after a context-limit stop. */
function restartsOf(ctx: TickCtx, card: string): number {
  return ctx.store.eventsOfKind("engineer.context-restart").filter((e) => e.data.card === card)
    .length;
}

function recordStop(ctx: TickCtx, row: SessionRow, tokens: number, limit: number): void {
  ctx.store.atomicallyNow(() => {
    ctx.store.appendEvent("session.stop-reason", {
      session: row.session_id,
      actor: "tick",
      reason: CONTEXT_LIMIT_REASON,
    });
    ctx.store.appendEvent("engineer.context-limit", {
      card: row.card_id,
      session: row.session_id,
      tokens,
      limit,
    });
  });
}

/** Tells the team lead the Engineer is stopped. */
function tellTeamLead(ctx: TickCtx, project: string, text: string): void {
  ctx.store.addDevdMessage({
    kind: "engineer-context-limit",
    type: "message",
    from: "tick",
    to: `tl:${project}`,
    text,
  });
}

/** Starts the new conversation, or tells the team lead when the card is bound, is Codex or the start fails. */
async function restartOrTell(
  ctx: TickCtx,
  project: string,
  row: SessionRow,
  at: { readonly tokens: number; readonly limit: number; readonly bound: boolean },
): Promise<void> {
  const { tokens, limit, bound } = at;
  const restarted =
    !bound && !usesCodexSession(row) && (await restartForLimit(ctx, row.session_id, tokens, limit));
  if (restarted) return;
  const card = row.card_id ?? "";
  // A bound card is not offered `devd resume`.
  const resume = bound
    ? ""
    : ` and run devd resume ${engineerName(storedKey(card))} to continue it`;
  tellTeamLead(
    ctx,
    project,
    `${cardLabel(ctx.config, card)}: Engineer stopped at the context limit (${tokens} tokens in the last turn; limit ${limit}). Split the card, or raise engineer.max_context_tokens${resume}.`,
  );
}

/**
 * Rule: continues an Engineer whose accepted phase notes (`engineer.phase-handoff-ready`) have
 * no `engineer.phase-handoff` yet as a new conversation that starts from the notes. It waits
 * for the session to be in the conversation of its held boundary and quiet. These restarts do
 * not count toward `MAX_CONTEXT_RESTARTS`. A failed resume tells the team lead and writes no
 * `engineer.phase-handoff`; the stopped session is not picked again.
 */
async function handOffPhases(ctx: TickCtx, project: string): Promise<void> {
  for (const ready of ctx.store.eventsOfKind("engineer.phase-handoff-ready")) {
    const { card, session, conversation, path } = ready.data;
    if (typeof card !== "string" || typeof session !== "string" || typeof path !== "string")
      continue;
    if (ctx.store.eventExists("engineer.phase-handoff", { ready: ready.id })) continue;
    const row = ctx.store.getSession(session);
    if (row === null || !(await readyToHandOff(ctx, row, { project, card, conversation })))
      continue;
    try {
      const notes = readFileSync(path, "utf8");
      const message = `devd: you ended the coding phase and wrote these notes. Your last conversation was stopped to free its context. This is a new conversation for the same card, in the same worktree.\n\n${notes}\n\nContinue from Next commands`;
      const stopped = await stopAndWait(ctx, session, {
        name: "context-limit",
        why: "phase handoff: the notes are written",
      });
      if (!stopped.ok) {
        recordError(ctx, project, card, "stop", `stop failed: ${stopped.error.kind}`);
        continue;
      }
      ctx.store.appendEvent("session.stop-reason", {
        session,
        actor: "tick",
        reason: CONTEXT_LIMIT_REASON,
      });
      const moved = await restart(ctx, session, message);
      if ("why" in moved) {
        tellTeamLead(
          ctx,
          project,
          `${cardLabel(ctx.config, card)}: Engineer stopped after its phase notes (event ${ready.id}) and the new conversation did not start: ${moved.why}. Run devd resume ${engineerName(storedKey(card))} to continue it.`,
        );
      } else {
        ctx.store.appendEvent("engineer.phase-handoff", {
          card,
          session,
          ready: ready.id,
          from: moved.from,
          to: moved.to,
          message_hash: createHash("sha256").update(message).digest("hex"),
        });
      }
      recordAct(ctx, project, {
        key: `phase-handoff:${ready.id}`,
        card,
        session,
        action: "stop",
      });
    } catch (e) {
      recordError(ctx, project, card, "stop", e);
    }
  }
}

/** True when `row` is the quiet Engineer of the card, still in the conversation of its held boundary. */
async function readyToHandOff(
  ctx: TickCtx,
  row: SessionRow,
  at: { readonly project: string; readonly card: string; readonly conversation: unknown },
): Promise<boolean> {
  return (
    row.role === "engineer" &&
    row.verifier !== true &&
    row.project === at.project &&
    row.card_id === at.card &&
    !usesCodexSession(row) &&
    row.status !== "gone" &&
    row.stopping_since === null &&
    !heldRestart(ctx, row) &&
    (row.conversation_id ?? row.session_id) === at.conversation &&
    (await toolFree(ctx, row, HANDOFF_QUIET_S))
  );
}
