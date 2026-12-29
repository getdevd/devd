import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../../core/run.ts";
import { tmuxName } from "../claude/pane.ts";
import type { SessionError, SessionRef } from "../runner.ts";
import { attemptMember, processAttemptMatches } from "./ps-scan.ts";

const isMacosRuntime = (runtime: string) => runtime === "claude" || runtime === "codex";

/** A registry belongs to the launch's existing secret hash, never to a process of an old run. */
export async function probeMacos(
  session: SessionRef,
  deps: {
    readonly clock: Clock;
    readonly logger: Logger;
    readonly lockDir: string;
    readonly env: Record<string, string>;
    readonly exec?: (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;
  },
  opts: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<Result<boolean, SessionError>> {
  const fail = (detail: string) => err<SessionError>({ kind: "status-failed", detail });
  if (
    !Number.isFinite(opts.timeoutMs) ||
    opts.timeoutMs <= 0 ||
    session.startedAtMs === undefined ||
    !Number.isFinite(session.startedAtMs) ||
    session.startedAtMs < 0 ||
    !isMacosRuntime(session.runtime) ||
    session.handle !== tmuxName(session.sessionId) ||
    session.attemptHash === undefined
  )
    return fail("strict probe needs an exact attempt identity and positive timeout");
  const { clock, logger } = deps;
  const limit = Math.min(5_000, opts.timeoutMs);
  const deadline = clock.now() + limit;
  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  const cancel = clock.timer(limit, () => controller.abort());
  const expired = () => signal.aborted || clock.now() >= deadline;
  const observe = async (cmd: string, args: string[]): Promise<Result<RunOutput, SessionError>> => {
    if (expired()) return fail("strict probe cancelled or timed out");
    const res = await (deps.exec ?? run)(
      {
        cmd,
        args,
        env: { ...deps.env, LC_ALL: "C" },
        purpose: `session: strict probe ${session.name}`,
        timeoutMs: Math.max(1, Math.floor(deadline - clock.now())),
      },
      { clock, logger, signal },
    );
    if (expired()) return fail("strict probe cancelled or timed out");
    if (!res.ok) return fail(describeRunError(res.error));
    if (
      res.value.timedOut ||
      res.value.signal !== null ||
      res.value.truncated ||
      res.value.exitCode === null
    )
      return fail("strict probe observation interrupted or unreadable");
    return res;
  };
  try {
    if (expired()) return fail("strict probe cancelled or timed out");
    const member = attemptMember(deps.lockDir, session.sessionId, session.attemptHash);
    if (!member.ok) return fail(member.error);
    if (member.value === null) return ok(false);
    const process = await observe("ps", [
      "-E",
      "-ww",
      "-o",
      "lstart=,command=",
      "-p",
      String(member.value.pid),
    ]);
    if (!process.ok) return process;
    if (
      process.value.exitCode !== 0 ||
      !processAttemptMatches(
        process.value.stdout,
        member.value.start,
        session.sessionId,
        session.attemptHash,
      )
    )
      return ok(false);
    const pane = await observe("tmux", [
      "-L",
      session.handle,
      "has-session",
      "-t",
      `=${session.handle}`,
      ";",
      "display-message",
      "-p",
      "-t",
      `=${session.handle}`,
      "#{pane_pid} #{pane_dead}",
    ]);
    return pane.ok
      ? ok(pane.value.exitCode === 0 && pane.value.stdout.trim() === `${member.value.pid} 0`)
      : pane;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    cancel();
    controller.abort();
  }
}
