import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { devdHome } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import type { SessionRow } from "../core/store.ts";
import { scrubSecrets, sessionSecretsToScrub } from "../core/verifier-secrets.ts";
import { refOf } from "./ref.ts";
import { describeSessionError, type SessionRunner } from "./runner.ts";

/** How many of the last pane lines an ended session keeps. */
const ENDED_PANE_LINES = 200;
/** How long a saved pane stays: the same 7 days as the saved output of a failed gate. */
const ENDED_PANE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** The longest the pane and status reads of one capture may take. */
const READ_MS = 5_000;

type Env = Readonly<Record<string, string | undefined>>;

export type EndedPaneDeps = {
  readonly clock: Clock;
  readonly logger: Logger;
  /** Names the devd home; the process environment when unset. */
  readonly env?: Env | undefined;
};

const dirOf = (env: Env | undefined): string => join(devdHome(env ?? process.env), "ended-panes");

/**
 * The last `ENDED_PANE_LINES` lines of a plain capture, for a runner that cannot tell output
 * from the blank screen rows below it: trailing blank lines go.
 */
function lastLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && (lines.at(-1) ?? "").trim() === "") lines.pop();
  return lines.slice(-ENDED_PANE_LINES);
}

/** Removes the saved panes that are older than 7 days. */
function removeOld(dir: string, clock: Clock): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (clock.now() - statSync(path).mtimeMs > ENDED_PANE_KEEP_MS) rmSync(path, { force: true });
    } catch {
      // A file that cannot be read or removed stays; the next capture tries again.
    }
  }
}

/** The text of the saved file: the pane and the exit status, or why the pane was not readable. */
async function readBody(
  row: SessionRow,
  runner: SessionRunner | null | undefined,
  deps: EndedPaneDeps,
  skipRead: boolean,
): Promise<string> {
  const unreadable = (why: string): string => {
    deps.logger.log({
      kind: "message",
      level: "warn",
      text: `${row.name}: pane not saved: ${why}`,
    });
    return `pane not readable: ${why}\nexit status unknown\n`;
  };
  if (skipRead || !runner) return unreadable("the machine of the session cannot be reached");
  try {
    const ref = refOf(row);
    const text = (lines: readonly string[], code: number | null) =>
      `${lines.join("\n")}\nexit status ${code ?? "unknown"}\n`;
    if (runner.endedPane !== undefined) {
      const ended = await runner.endedPane(ref, ENDED_PANE_LINES, { timeoutMs: READ_MS });
      return ended.ok
        ? text(ended.value.lines, ended.value.code)
        : unreadable(describeSessionError(ended.error));
    }
    const pane = await runner.pane(ref, ENDED_PANE_LINES, { timeoutMs: READ_MS });
    return pane.ok
      ? text(lastLines(pane.value), null)
      : unreadable(describeSessionError(pane.error));
  } catch (e) {
    return unreadable(e instanceof Error ? e.message : String(e));
  }
}

/**
 * The pane with each secret value that the session was started with replaced by its variable
 * name. The values are the exact ones held at the start, not a new read. When they are kept but
 * cannot be read, the pane is not saved: it could hold a value.
 */
function scrubbed(row: SessionRow, body: string, deps: EndedPaneDeps): string {
  const kept = sessionSecretsToScrub(deps.env ?? process.env, row.session_id);
  if (!kept.ok)
    return "pane not saved: the secret values could not be read to scrub it\nexit status unknown\n";
  return scrubSecrets(body, kept.value);
}

/**
 * Saves the last 200 pane lines and the process exit status of a session that ends, to a
 * file under the devd home that only this user can read. Call it before the session's unit
 * is stopped: after that the pane is gone. A pane that cannot be read is logged once and the
 * file says so. It never throws, so a failed capture never blocks the end of the session.
 */
export async function captureEndedPane(
  row: SessionRow,
  runner: SessionRunner | null | undefined,
  deps: EndedPaneDeps,
  opts: { readonly skipRead?: boolean } = {},
): Promise<void> {
  try {
    const dir = dirOf(deps.env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    removeOld(dir, deps.clock);
    const body = scrubbed(row, await readBody(row, runner, deps, opts.skipRead === true), deps);
    writeFileSync(join(dir, `${row.session_id}-${deps.clock.now()}.txt`), body, { mode: 0o600 });
  } catch (e) {
    deps.logger.log({
      kind: "message",
      level: "warn",
      text: `${row.name}: pane not saved: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
}

/** The text of the newest saved pane of a session, or null when none is kept. */
export function savedEndedPane(env: Env, sessionId: string): string | null {
  try {
    const dir = dirOf(env);
    const stamp = (name: string) => Number(name.slice(sessionId.length + 1, -4));
    const newest = readdirSync(dir)
      .filter((n) => n.startsWith(`${sessionId}-`) && n.endsWith(".txt"))
      .sort((a, b) => stamp(a) - stamp(b))
      .at(-1);
    if (newest === undefined) return null;
    return readFileSync(join(dir, newest), "utf8");
  } catch {
    return null;
  }
}
