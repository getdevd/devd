import { parseOpenDecisions } from "./card-sections.ts";
import type { Store } from "./store.ts";

/** A backlog card as the notice reads it. */
export type BacklogText = {
  readonly id: string;
  readonly milestone: string | null;
  readonly description: string;
};

const NOTICED = "owner.decision-noticed";

/**
 * Sends the owner one message per milestone for the open `who: owner` lines that no earlier
 * message named. The message and the events that remember its topics are stored together, so a
 * topic is sent once. Returns the ids of the messages sent.
 */
export function noticeOwnerOfOpenDecisions(store: Store, cards: readonly BacklogText[]): number[] {
  const byMilestone = new Map<string, { card: string; topic: string }[]>();
  for (const card of cards) {
    for (const d of parseOpenDecisions(card.description).lines) {
      if (d.who !== "owner") continue;
      if (store.eventExists(NOTICED, { card: card.id, topic: d.topic })) continue;
      const key = card.milestone ?? "no milestone";
      byMilestone.set(key, [...(byMilestone.get(key) ?? []), { card: card.id, topic: d.topic }]);
    }
  }
  const sent: number[] = [];
  for (const [milestone, topics] of byMilestone) {
    const lines = topics.map((t) => `- ${t.topic} (card ${t.card})`);
    const text = `ACTION: ${topics.length} owner decision${topics.length === 1 ? "" : "s"} open in ${milestone}. The cards cannot reach Ready until you decide:\n${lines.join("\n")}`;
    sent.push(
      store.atomically(() => {
        const id = store.addDevdMessage({
          kind: "owner-decisions-open",
          type: "message",
          from: "poll",
          to: "owner",
          text,
        });
        for (const t of topics)
          store.appendEvent(NOTICED, { card: t.card, topic: t.topic, message: id });
        return id;
      }),
    );
  }
  return sent;
}
