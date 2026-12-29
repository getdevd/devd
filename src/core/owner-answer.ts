import { PATTERN_KIND, recordAnswer } from "./gap.ts";
import { answerNeedsFromOwnerText } from "./owner-need.ts";
import type { Store } from "./store.ts";

/** The states in which a gap or finding waits for the owner's answer. */
const WAITING = new Set(["reported", "declined", "reopened"]);

const ANSWER = /\b(finding|gap)\s+(\d+)\s+(yes|no)\b/gi;

type Said = { word: string; id: number; yes: boolean; reason: string };

/** The answers an owner text holds: `finding 4 yes`, `finding 5 no <reason>`, and the same with `gap`. */
function answersIn(text: string): Said[] {
  const found = [...text.matchAll(ANSWER)];
  return found.map((m, i) => {
    const from = (m.index ?? 0) + m[0].length;
    const to = found[i + 1]?.index ?? text.length;
    return {
      word: (m[1] ?? "").toLowerCase(),
      id: Number(m[2]),
      yes: (m[3] ?? "").toLowerCase() === "yes",
      reason: text
        .slice(from, to)
        .replace(/^[\s:,.;-]+/, "")
        .trim(),
    };
  });
}

/**
 * The one rule for every route the owner's text takes: it answers the owner's needs as before,
 * then records each `finding <id> yes|no <reason>` and `gap <id> yes|no <reason>` it holds. A
 * text with neither word records nothing. The route is the proof that the owner wrote the text,
 * so the answer has no owner prompt unless a route gives one.
 */
export function answerFromOwnerText(
  store: Store,
  text: string,
  opts: Parameters<typeof answerNeedsFromOwnerText>[2] & { readonly prompt?: number } = {},
): void {
  const { prompt, ...needOpts } = opts;
  answerNeedsFromOwnerText(store, text, needOpts);
  for (const said of answersIn(text)) {
    store.atomicallyNow(() => {
      const gap = store.listGaps().find((g) => g.id === said.id);
      const isFinding = gap?.cause_kind === PATTERN_KIND;
      if (gap === undefined || !WAITING.has(gap.state) || isFinding !== (said.word === "finding"))
        return;
      const verb = said.yes ? "approve" : "decline";
      recordAnswer(
        store,
        gap,
        verb,
        "owner",
        said.yes ? "" : said.reason || "no reason given",
        prompt ?? null,
      );
    });
  }
}
