import { z } from "zod";

/**
 * The stage devd keeps for a card. It is devd's own value: the tracker shows a copy of it.
 * `backlog` and `todo` are two not-started stages. `other` is never stored; it only names a
 * tracker state that devd has no stage for.
 */
export const CardStage = z.enum([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
]);
export type CardStage = z.infer<typeof CardStage>;

/** What a tracker read showed: a stage, or a state devd has no stage for. */
export type ObservedStage = CardStage | "other";

/** The team's state names, the part of a connection's config that maps stages to names. */
export type StageNames = {
  readonly backlog?: string | undefined;
  readonly todo?: string | undefined;
  readonly ready: string;
  readonly in_progress: string;
  readonly in_review: string;
  readonly done: string;
  readonly canceled?: string | undefined;
};

/** The names a team uses when its config leaves one out. */
export const DEFAULT_STAGE_NAMES: StageNames = {
  backlog: "Backlog",
  todo: "Todo",
  ready: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};

/** The stage a tracker state name shows, or `other` when the team's names do not list it. */
export function stageOfName(name: string, names: StageNames): ObservedStage {
  if (name === names.in_progress) return "in_progress";
  if (name === names.in_review) return "in_review";
  if (name === names.done) return "done";
  if (name === (names.canceled ?? "Canceled") || name === "Cancelled") return "canceled";
  if (name === names.ready || name === (names.todo ?? "Todo")) return "todo";
  if (name === (names.backlog ?? "Backlog")) return "backlog";
  return "other";
}

/** What a cached state name shows when no config is at hand (the one-time migration). */
export function observedOfLooseName(name: string): ObservedStage {
  const n = name.toLowerCase().replace(/[\s_-]+/g, "");
  if (n === "done") return "done";
  if (n === "canceled" || n === "cancelled") return "canceled";
  if (n === "inprogress") return "in_progress";
  if (n === "inreview") return "in_review";
  return n === "backlog" ? "backlog" : "todo";
}

/** The stage of a cached state name when no config is at hand: the backlog is `todo` (the one-time migration; a later one splits it). */
export function stageOfLooseName(name: string): CardStage {
  const observed = observedOfLooseName(name);
  return observed === "backlog" || observed === "other" ? "todo" : observed;
}

/** The stage a `card.moved` event names; `ready` is the tracker's Todo. Null for any other value. */
export function stageOfEventState(state: unknown): CardStage | null {
  if (state === "ready") return "todo";
  const parsed = CardStage.safeParse(state);
  return parsed.success ? parsed.data : null;
}

/** The usual tracker name of each stage: the text that blockers and refusals show. */
export const STAGE_LABEL: Readonly<Record<CardStage, string>> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};
