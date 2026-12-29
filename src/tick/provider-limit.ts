import { z } from "zod";
import { tickUsageLimitPatterns } from "../core/config.ts";
import {
  activeHold,
  DEFAULT_PROBE_MINUTES,
  HELD_TOOLS,
  type HeldTool,
  holdFromSignal,
} from "../core/provider-hold.ts";
import type { SessionRow } from "../core/store.ts";
import { quotaResetOf } from "../gates/review/reviewer.ts";
import { attentionOf, type ScanFacts } from "../sessions/attention.ts";
import { runnerOf } from "../sessions/lifecycle.ts";
import { heldToolOf } from "../sessions/limit-quiet.ts";
import { paneBusy, paneState, usageLimited } from "../sessions/pane-text.ts";
import { isPendingRemoteStart, isStartingLocally, refOf } from "../sessions/ref.ts";
import { type ScanReads, scanReads } from "../sessions/runner.ts";
import { HQ } from "../sessions/spawn.ts";
import type { TickCtx } from "./pass.ts";

/** What the rule reads of a tick pass. */
type LimitCtx = Pick<TickCtx, "config" | "store" | "life">;

/** The pane lines one read asks for. `usageLimited` looks at the last 15 non-empty lines of them. */
const PANE_LINES = 40;
/** The most characters of limit text that an event keeps. */
const TEXT_CHARS = 1000;

/**
 * A line that devd itself printed in a pane: the refusal of a held call, the refusal of a start
 * or resume, and a line of `devd limit`. Each holds a limit phrase, but none is the provider's.
 */
const DEVD_LINE =
  /\bprovider(?:-held:| (?:claude|codex) is held\b)|^\s*(?:claude|codex) held (?:until|reset unknown)\b/i;

/** The pane text without the lines devd printed. */
const withoutDevdLines = (text: string): string =>
  text
    .split("\n")
    .filter((l) => !DEVD_LINE.test(l))
    .join("\n");

/** The lines of the last 15 non-empty lines of `text` that a limit pattern matches. */
function limitLines(text: string, patterns: readonly string[]): string[] {
  const lines = text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .slice(-15);
  const res = patterns.map((p) => new RegExp(p, "i"));
  return lines.filter((l) => res.some((re) => re.test(l))).map((l) => l.trim());
}

/** The running local sessions of every role that a hold can name, and that no wait holds. */
function watched(ctx: LimitCtx): SessionRow[] {
  const now = ctx.life.clock.now();
  return ctx.store
    .runningSessions()
    .filter(
      (r) =>
        r.state === "running" &&
        r.machine === HQ &&
        r.wait_reason == null &&
        !isPendingRemoteStart(r) &&
        !isStartingLocally(r, now) &&
        heldToolOf(r) !== null,
    );
}

/** The facts of one read of a running session, as the scan builds them. */
function factsOf(read: ScanReads, text: string): ScanFacts | null {
  if (!read.status.ok || read.status.value !== "running") return null;
  if (read.activity?.ok !== true || read.idle?.ok !== true || read.pane?.ok !== true) return null;
  return {
    store_status: "running",
    exit_reason: null,
    status: { ok: true, value: "running" },
    activity: { ok: true, value: read.activity.value },
    idle: { ok: true, value: read.idle.value },
    pane: { ok: true, text },
    unread_count: 0,
  };
}

/** True when a `session.limit-seen` of the session holds this text. */
function seenBefore(ctx: LimitCtx, session: string, text: string): boolean {
  let seen = false;
  ctx.store.eachEventNewestFirst("session.limit-seen", { session }, (e) => {
    seen = e.data.text === text;
    return !seen;
  });
  return seen;
}

/**
 * Stores a hold, and one `session.limit-seen`, for each quiet session whose pane shows the usage
 * limit of its provider with no tool running. The session is not stopped or touched.
 */
async function seeLimits(ctx: LimitCtx): Promise<void> {
  const rows = watched(ctx);
  const first = rows[0];
  if (first === undefined) return;
  const patterns = tickUsageLimitPatterns(ctx.config);
  // A read that fails or throws is no signal: the next pass reads again, and no error is stored.
  const res = await scanReads(
    runnerOf(first, ctx.life),
    rows.map(refOf),
    PANE_LINES,
    ctx.life.clock,
  ).catch(() => null);
  if (res === null || !res.ok) return;
  const byId = new Map(res.value.map((r) => [r.sessionId, r]));
  for (const row of rows) {
    const read = byId.get(row.session_id);
    const tool = heldToolOf(row);
    if (read === undefined || tool === null || read.pane?.ok !== true) continue;
    const pane = withoutDevdLines(read.pane.value);
    const facts = factsOf(read, pane);
    if (facts === null || attentionOf(facts, patterns).attention !== "usage-limit") continue;
    const lines = limitLines(pane, patterns);
    const text = lines.join("\n").slice(0, TEXT_CHARS);
    if (lines[0] === undefined || seenBefore(ctx, row.session_id, text)) continue;
    const now = ctx.life.clock.now();
    ctx.store.atomicallyNow(() => {
      holdFromSignal(ctx.store, {
        tool,
        line: lines[0] ?? "",
        reset: quotaResetOf(text, new Date(now))?.getTime() ?? null,
        now,
        source: "session",
        probeMinutes: ctx.config.tick?.limit_probe_minutes ?? DEFAULT_PROBE_MINUTES,
      });
      ctx.store.appendEvent("session.limit-seen", { session: row.session_id, tool, text });
    });
  }
}

/** The id of the newest event of `kind` of `tool`, or 0. */
function newestId(ctx: LimitCtx, kind: string, tool: HeldTool): number {
  let id = 0;
  ctx.store.eachEventNewestFirst(
    kind,
    { tool },
    (e) => {
      id = e.id;
      return false;
    },
    0,
    1,
  );
  return id;
}

/** The running sessions of `tool` with a `session.limit-seen` after the event `after`. */
function limited(ctx: LimitCtx, tool: HeldTool, after: number): SessionRow[] {
  const ids = new Set<string>();
  ctx.store.eachEventNewestFirst(
    "session.limit-seen",
    { tool },
    (e) => {
      const session = z.string().safeParse(e.data.session);
      if (session.success) ids.add(session.data);
      return true;
    },
    after,
  );
  return watched(ctx).filter((r) => heldToolOf(r) === tool && ids.has(r.session_id));
}

/** The line that tells a session to go on. */
const goOnText = (tool: HeldTool): string =>
  `devd: the usage limit of ${tool} is over. Go on with the work you were doing.`;

/**
 * One Escape for a session whose pane shows no prompt, no busy turn and still the limit text: a
 * dialog that the limit opened. A pane that cannot be read gets none.
 */
async function closeDialog(ctx: LimitCtx, row: SessionRow): Promise<void> {
  const runner = runnerOf(row, ctx.life);
  const ref = refOf(row);
  const pane = await runner.pane(ref, PANE_LINES, { styled: true }).catch(() => null);
  if (pane === null || !pane.ok) return;
  const patterns = tickUsageLimitPatterns(ctx.config);
  const text = withoutDevdLines(pane.value);
  if (paneBusy(text) || paneState(text) === "prompt" || !usageLimited(text, patterns)) return;
  await runner.sendKeys(ref, "Escape").catch(() => null);
}

/** The one transaction of the end of a hold; it does nothing when another pass already stored it. */
function holdOver(ctx: LimitCtx, tool: HeldTool, over: number, told: readonly SessionRow[]): void {
  if (activeHold(ctx.store, tool, ctx.life.clock.now()) !== null) return;
  if (newestId(ctx, "tick.hold-over", tool) !== over) return;
  for (const row of ctx.store.runningSessions()) {
    if (row.state !== "running" || heldToolOf(row) !== tool) continue;
    ctx.store.restartProgress(row.session_id);
    ctx.store.restartIdle(row.session_id);
    // The stall check of the audit counts from the end of the hold, not from its own old read.
    const stall = ctx.store.auditStall(row.session_id);
    if (stall !== null)
      ctx.store.saveAuditStall(row.session_id, { ...stall, since: ctx.life.clock.now() });
  }
  ctx.store.appendEvent("tick.hold-over", { tool });
  for (const row of told)
    ctx.store.addDevdMessage({
      kind: "session-nudge",
      type: "message",
      from: "tick",
      to: row.name,
      text: goOnText(tool),
    });
}

/**
 * The end of a hold: for a tool with no active hold that was held since its last `tick.hold-over`,
 * one transaction starts the progress and idle clocks of its running sessions again, stores the
 * event, and queues one `session-nudge` to each session that showed the limit in that hold.
 */
async function endHolds(ctx: LimitCtx): Promise<void> {
  for (const tool of HELD_TOOLS) {
    if (activeHold(ctx.store, tool, ctx.life.clock.now()) !== null) continue;
    const held = newestId(ctx, "provider.held", tool);
    const over = newestId(ctx, "tick.hold-over", tool);
    if (held === 0 || over > held) continue;
    const told = limited(ctx, tool, over);
    for (const row of told) await closeDialog(ctx, row);
    ctx.store.atomicallyNow(() => holdOver(ctx, tool, over, told));
  }
}

/**
 * Rule: a session that shows its provider's usage limit is left alone during the hold and told
 * to go on when it ends. With `hq` in the config nothing is read or stored.
 */
export async function providerLimit(ctx: LimitCtx): Promise<void> {
  if (ctx.config.hq !== undefined) return;
  await seeLimits(ctx);
  await endHolds(ctx);
}
