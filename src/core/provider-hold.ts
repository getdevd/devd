import { z } from "zod";
import type { Store } from "./store.ts";

/**
 * The tools that bill a subscription, and so the only providers a hold can name. `vertex` and
 * `openrouter` bill by key and are never held.
 */
const HeldToolSchema = z.enum(["claude", "codex"]);
export type HeldTool = z.infer<typeof HeldToolSchema>;

export const isHeldTool = (tool: string): tool is HeldTool =>
  HeldToolSchema.safeParse(tool).success;

const HoldSourceSchema = z.enum(["review", "once", "session", "manual"]);
export type HoldSource = z.infer<typeof HoldSourceSchema>;
export type ReleaseReason = "probe-ok" | "probe-failed-open" | "manual";

/** The 60 seconds after `until` that stop "resets 3pm" from being read as the next day. */
const HOLD_GRACE_MS = 60_000;
/** Minutes between probes of a hold with no reset time, unless the config says otherwise. */
export const DEFAULT_PROBE_MINUTES = 30;
const TEXT_CHARS = 200;

/** One stored hold of a provider. */
export type Hold = {
  readonly tool: HeldTool;
  /** Epoch ms of the reset, or null when the limit text names none. */
  readonly until: number | null;
  /** Epoch ms of the next probe; null when `until` is known. */
  readonly probe_at: number | null;
  readonly source: HoldSource;
  readonly text: string;
  /** Epoch ms at which the hold was stored. */
  readonly at: number;
  /** The id of the event that stored it. */
  readonly id: number;
};

type EventLog = Pick<Store, "appendEvent" | "eachEventNewestFirst">;

/** The data of a `provider.held` event. */
const HeldData = z.object({
  until: z.number().nullable(),
  probe_at: z.number().nullable(),
  source: HoldSourceSchema,
  text: z.string(),
});

/** The newest hold event of `tool`: a `provider.held` is a hold, a `provider.released` is none. */
function newest(store: EventLog, tool: HeldTool): Hold | null {
  const found: { hold: Hold | null } = { hold: null };
  store.eachEventNewestFirst(
    ["provider.held", "provider.released"],
    { tool },
    (e) => {
      const data = e.kind === "provider.held" ? HeldData.safeParse(e.data) : null;
      if (data?.success === true) found.hold = { tool, ...data.data, at: e.at, id: e.id };
      return false;
    },
    0,
    1,
  );
  return found.hold;
}

/** The hold of `tool` that is active at `now`, or null. */
export function activeHold(store: EventLog, tool: HeldTool, now: number): Hold | null {
  const hold = newest(store, tool);
  if (hold === null) return null;
  if (hold.until !== null && now >= hold.until + HOLD_GRACE_MS) return null;
  return hold;
}

/** Every active hold, one per held tool. */
export function activeHolds(store: EventLog, now: number): Hold[] {
  return HeldToolSchema.options.flatMap((tool) => activeHold(store, tool, now) ?? []);
}

/** True when the newest event of `tool` is still the hold `hold`: no later hold or release. */
export function stillHeld(store: EventLog, hold: Hold): boolean {
  return newest(store, hold.tool)?.id === hold.id;
}

/** The tools a hold can name, in the order the listing shows them. */
export const HELD_TOOLS: readonly HeldTool[] = HeldToolSchema.options;

/** Stores one `provider.held` event. */
export function appendHold(store: EventLog, hold: Omit<Hold, "at" | "id">): void {
  store.appendEvent("provider.held", {
    tool: hold.tool,
    until: hold.until,
    probe_at: hold.probe_at,
    source: hold.source,
    text: hold.text.slice(0, TEXT_CHARS),
  });
}

/**
 * Stores a hold of `tool` from a limit line seen at `now`. `reset` is the reset time the line
 * names (epoch ms) or null. A signal while a hold with a known reset is active changes nothing;
 * a known reset replaces an unknown hold; any other signal makes a new hold.
 */
export function holdFromSignal(
  store: EventLog,
  given: {
    readonly tool: HeldTool;
    readonly line: string;
    readonly reset: number | null;
    readonly now: number;
    readonly source: HoldSource;
    readonly probeMinutes: number;
  },
): void {
  const { tool, now } = given;
  const active = activeHold(store, tool, now);
  // A reset already past its grace is no evidence of a state: keep it as unknown.
  const reset = given.reset !== null && now < given.reset + HOLD_GRACE_MS ? given.reset : null;
  if (active !== null && (active.until !== null || reset === null)) return;
  appendHold(store, {
    tool,
    until: reset,
    probe_at: reset === null ? now + given.probeMinutes * 60_000 : null,
    source: given.source,
    text: given.line,
  });
}

/** Stores `provider.released` for `tool`. */
export function releaseHold(store: EventLog, tool: HeldTool, reason: ReleaseReason): void {
  store.appendEvent("provider.released", { tool, reason });
}

/** Moves the next probe of an unknown hold on to `probeAt`, as a new `provider.held` of the same hold. */
export function moveProbe(store: EventLog, hold: Hold, probeAt: number): void {
  appendHold(store, { ...hold, probe_at: probeAt });
}

/** The holds with an unknown reset whose probe is due at `now`. */
export function dueProbes(store: EventLog, now: number): Hold[] {
  return activeHolds(store, now).filter(
    (h) => h.until === null && h.probe_at !== null && now >= h.probe_at,
  );
}

/** How a hold ends, as the listing and the refusal say it. */
export function untilText(hold: Pick<Hold, "until" | "probe_at">): string {
  return hold.until === null
    ? `reset unknown, next probe ${new Date(hold.probe_at ?? 0).toISOString()}`
    : `until ${new Date(hold.until).toISOString()}`;
}

/** The text of a call that a hold refuses. It holds a usage-limit phrase, so a caller reads it as a quota stop. */
export function refusalDetail(hold: Hold): string {
  return `provider ${hold.tool} is held ${hold.until === null ? `(${untilText(hold)})` : untilText(hold)}: usage limit reached`;
}

/** What a model-call wrapper reads and feeds. */
export interface ProviderHolds {
  /** The active hold of `tool`, or null. A tool that is never held has none. */
  active(tool: string): Hold | null;
  /** Notes a limit message of a failed call; a message with no limit text stores nothing. */
  note(tool: string, text: string, source: HoldSource): void;
}

/** A `ProviderHolds` that holds nothing. */
export const NO_HOLDS: ProviderHolds = { active: () => null, note: () => undefined };

/** The start of the detail of a start or resume that a hold refuses. */
const HELD_REFUSAL = "provider-held:";

/**
 * The refusal of a start or resume on `tool` while it is held at `now`, or null. It names the tool
 * and the time, and holds no usage-limit phrase: it is a wait, not a quota stop.
 */
export function heldRefusal(store: EventLog, tool: HeldTool, now: number): string | null {
  const hold = activeHold(store, tool, now);
  return hold === null ? null : `${HELD_REFUSAL} ${tool} is held, ${untilText(hold)}`;
}

/** True for the text of a refusal that `heldRefusal` made, whole or as one line of a longer text. */
export function isHeldRefusal(text: string): boolean {
  return text.includes(`${HELD_REFUSAL} `);
}
