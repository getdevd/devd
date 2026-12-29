import type { SessionRow, Store } from "../core/store.ts";
import { type LifecycleDeps, runnerOf } from "../sessions/lifecycle.ts";
import { refOf } from "../sessions/ref.ts";
import { messageReaderOf } from "../sessions/runner.ts";

/** The text of a flag for a session that a resume left with a background command and nothing more. */
export const firstTurnExitLine = (card: string, command: string): string =>
  `${card} ended again after a resume (its first turn ended while the background command ${command} still ran; the tick does not resume it again)`;

/**
 * The background command of a session that the tick resumed and that ended in its first
 * completed model turn with a background command as its last tool call; null for any other
 * exit. The first such exit of a resume writes one `resume.first-turn-exit` event; a later pass
 * finds it and writes nothing. A turn is complete when its message holds no tool call, so tool
 * records and bookkeeping events do not advance the count.
 */
export async function firstTurnExit(
  ctx: { readonly store: Store; readonly life: Pick<LifecycleDeps, "runner" | "runnerFor"> },
  session: SessionRow,
  card: string,
): Promise<string | null> {
  const { store } = ctx;
  const id = session.session_id;
  const exit = store.latestExitOf(id);
  const resumed = store.lastAutoResumeAt(id);
  if (exit === null || resumed === null) return null;
  let ended = 0;
  store.eachEventNewestFirst("session.exit", { session: id }, (e) => {
    ended = e.at;
    return false;
  });
  if (ended <= resumed) return null;
  let known: string | null = null;
  store.eachEventNewestFirst("resume.first-turn-exit", { session: id, exit: exit.id }, (e) => {
    known = typeof e.data.command === "string" ? e.data.command : "";
    return false;
  });
  if (known !== null) return known;
  const reader = messageReaderOf(runnerOf(session, ctx.life));
  if (reader === null) return null;
  const read = await reader.messages(refOf(session), resumed).catch(() => null);
  if (read === null || !read.ok || read.value === null) return null;
  const turns = read.value.filter((m) => m.at > resumed).sort((a, b) => a.at - b.at);
  if (turns.filter((m) => m.calls_tool === false).length !== 1) return null;
  const command = turns.findLast((m) => m.calls_tool === true)?.background ?? null;
  if (command === null) return null;
  store.appendEvent("resume.first-turn-exit", { session: id, card, exit: exit.id, command });
  return command;
}
