import { readFileSync } from "node:fs";
import { join } from "node:path";
import { devdHome } from "../core/config.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import { isHeldRefusal } from "../core/provider-hold.ts";
import type { SessionRow } from "../core/store.ts";
import { messageOf, recordAct, recordError, type TickCtx } from "./pass.ts";

/** The TL handoff file of the project: `handoff/<session name, ':' as '-'>.md` in the devd home. */
const handoffFile = (ctx: TickCtx, project: string): string =>
  join(devdHome(ctx.env), "handoff", `tl-${project}.md`);

/** The handoff text to start with, or why there is none. */
type Handoff = { readonly text: string } | { readonly lack: string };

function readHandoff(ctx: TickCtx, project: string): Handoff {
  try {
    const text = readFileSync(handoffFile(ctx, project), "utf8");
    return text === "" ? { lack: "the handoff file could not be read: it was empty" } : { text };
  } catch (e) {
    const missing = e instanceof Error && "code" in e && e.code === "ENOENT";
    return {
      lack: missing ? "the handoff file was missing" : "the handoff file could not be read",
    };
  }
}

async function tellEm(
  ctx: TickCtx,
  project: string,
  line: string,
  kind: MessageKind,
): Promise<void> {
  const res = await ctx.tell(["tell", "em", line], undefined, undefined, kind);
  if (res.exitCode !== 0)
    recordError(
      ctx,
      project,
      null,
      "spawn",
      `tell em failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
    );
}

const restartKey = (project: string): string => `tl-restart:${project}`;

/** True when the TL session vanished and nothing else is about to recover it. */
export function lost(ctx: Pick<TickCtx, "store">, project: string, newest: SessionRow): boolean {
  if (newest.status !== "gone") return false;
  // A session that devd ended on purpose is not a loss.
  if (newest.exit_reason !== null) return false;
  // `devd poll` resumes a lost TL once; the restart is for the loss after that. A session
  // this rule started is not resumed by poll first, so it waits for nothing.
  const key = restartKey(project);
  const restarted = ctx.store.eventExists("tick.act", { key, session: newest.session_id });
  return restarted || ctx.store.crashResumes(newest.session_id) > 0;
}

/** Why a refused TL start failed. */
function spawnFailure(first: string, exitCode: number): string {
  return first === "" ? `spawn exited ${exitCode}` : first;
}

/**
 * Rule: when the project's newest TL session is gone, starts one new TL session whose first
 * prompt is the handoff file, and tells the EM once. A failed start is told to the EM; the
 * project stays eligible, as its newest TL session is still gone.
 */
export async function restartGoneTl(ctx: TickCtx, project: string): Promise<void> {
  const name = `tl:${project}`;
  const newest = ctx.store.listSessions().findLast((r) => r.name === name);
  if (newest === undefined || !lost(ctx, project, newest)) return;
  const repo = ctx.config.projects?.[project]?.repo;
  if (repo === undefined) return;
  const handoff = readHandoff(ctx, project);
  const argv = ["spawn", "tl", "--project", project];
  if ("text" in handoff) argv.push("--prompt", handoff.text);
  let failure: string | null = null;
  try {
    const res = await ctx.unlocked(() => ctx.seams.spawn(argv, repo));
    if (ctx.lockLost !== null) return recordError(ctx, project, null, "spawn", ctx.lockLost);
    if (res.exitCode !== 0) {
      const first = res.stderr.split("\n")[0]?.trim() ?? "";
      // A held provider is a wait: the project stays eligible and the EM hears nothing.
      if (isHeldRefusal(first)) return;
      failure = spawnFailure(first, res.exitCode);
    }
  } catch (e) {
    failure = messageOf(e);
  }
  // A start whose unit runs on throws, and the lock is lost all the same: say so, and do not
  // tell the EM that the start failed.
  if (ctx.lockLost !== null) return recordError(ctx, project, null, "spawn", ctx.lockLost);
  if (failure !== null)
    return tellEm(
      ctx,
      project,
      `devd tick: the TL session of project ${project} is gone and could not be restarted: ${failure}`,
      "tl-restart-failed",
    );
  // Poll's resume-once does not apply to the session this start made.
  const started = ctx.store.listSessions().findLast((r) => r.name === name);
  if (started !== undefined && started.session_id !== newest.session_id)
    recordAct(ctx, project, {
      key: restartKey(project),
      card: name,
      session: started.session_id,
      action: "spawn",
    });
  const how = "text" in handoff ? "with its handoff" : `without a handoff: ${handoff.lack}`;
  await tellEm(
    ctx,
    project,
    `devd tick: the TL session of project ${project} was gone; started a new one ${how}`,
    "tl-restarted",
  );
}
