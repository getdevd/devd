import type { Clock } from "../core/clock.ts";
import { settleWithin } from "../core/deadline.ts";
import type { Logger } from "../core/log.ts";
import type { Result } from "../core/result.ts";
import {
  describeSessionError,
  type SessionError,
  type SessionRef,
  type SessionStatus,
} from "./runner.ts";

const STARTUP_POLLS = 3;
const STARTUP_POLL_MS = 1_000;
const STARTUP_POLL_MIN_MS = 10;
const STARTUP_STATUS_MS = 2_000;

/** The error detail of a session that ended inside the startup window. */
export const ENDED_AT_ONCE = "the session ended within 3 s of starting";

type StartupDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly status: (
    session: SessionRef,
    opts: { timeoutMs: number; signal: AbortSignal },
  ) => Promise<Result<SessionStatus, SessionError>>;
};

/**
 * `DEVD_STARTUP_POLL_MS` (a test hook, read from the runner env) replaces the sleep between
 * startup polls when it is a whole number from 10 to 1000; any other value is ignored.
 */
function startupPollMs({ env, logger }: StartupDeps): number {
  const raw = env.DEVD_STARTUP_POLL_MS;
  if (raw === undefined) return STARTUP_POLL_MS;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isSafeInteger(n) && n >= STARTUP_POLL_MIN_MS && n <= STARTUP_POLL_MS) return n;
  logger.log({
    kind: "message",
    level: "warn",
    text: `DEVD_STARTUP_POLL_MS "${raw}" ignored`,
  });
  return STARTUP_POLL_MS;
}

/** Polls a new session; a session that has ended within the window is a failed start. */
export async function survivesStartup(deps: StartupDeps, session: SessionRef): Promise<boolean> {
  const { clock, logger } = deps;
  const pollMs = startupPollMs(deps);
  for (let i = 0; i < STARTUP_POLLS; i++) {
    await clock.sleep(pollMs);
    const res = await settleWithin(clock, STARTUP_STATUS_MS, (signal) =>
      deps.status(session, { timeoutMs: STARTUP_STATUS_MS, signal }),
    );
    if (!res.done) {
      logger.log({
        kind: "message",
        level: "warn",
        text: `${session.name}: its status did not answer in time; counted as running`,
      });
    } else if (!res.value.ok) {
      logger.log({
        kind: "message",
        level: "warn",
        text: `${session.name}: ${describeSessionError(res.value.error)}; counted as running`,
      });
    } else if (res.value.value === "stopped") return false;
  }
  return true;
}
