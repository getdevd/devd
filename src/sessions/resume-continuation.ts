import { realpathSync } from "node:fs";
import type { Clock } from "../core/clock.ts";
import { CardId } from "../core/ids.ts";
import { ok } from "../core/result.ts";
import type { ReviewVerdictRow, Store } from "../core/store.ts";
import { landingState } from "../flow/acceptance.ts";
import { cardKeyOf } from "../gates/review/card-key.ts";
import { readChange } from "../gates/review/change.ts";
import { pmvRefusal } from "./done-readiness.ts";

type Key = { readonly baseCommit: string; readonly headTree: string };

/** The key of this worktree's verify results, and the repo key they are stored under. */
type VerifyKey = { readonly key: Key | null; readonly repoKey: string };

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Read only continuation facts available on this host. A card of several repos asks for the
 * review at the card's key, as full verify and ship do, and for the verify results of the
 * repo at `cwd` under its repo key.
 */
export async function resumeContinuation(
  card: string,
  cwd: string,
  store: Store,
  clock: Clock,
): Promise<string> {
  const deps = { clock, logger: { log: () => {} } };
  const all = await cardKeyOf(store, card, deps);
  if (!all.ok) return renderContinuation(card, store, null);
  if (all.value !== null) {
    const own = all.value.parts.find((part) => realPath(part.repo) === realPath(cwd));
    return renderContinuation(card, store, all.value, {
      key: own ?? null,
      repoKey: own?.key ?? "",
    });
  }
  const change = await readChange(cwd, undefined, deps);
  return renderContinuation(card, store, change.ok ? change.value : null);
}

function findingIds(review: ReviewVerdictRow): string {
  try {
    const findings: unknown = JSON.parse(review.findings);
    if (Array.isArray(findings)) {
      const ids = findings
        .map((f) => (typeof f?.id === "string" && f.id.length > 0 ? f.id : "unknown"))
        .sort();
      return ids.length ? ids.join(", ") : "unknown";
    }
  } catch {
    /* An unreadable ledger cannot establish finding IDs. */
  }
  return "unknown";
}

function reviewLine(card: string, store: Store, key: Key | null): string {
  const command = `devd review --card ${card}`;
  if (key === null) {
    const latest = store.reviewVerdictsForCard(card).at(-1);
    const failed =
      latest?.verdict === "FAIL"
        ? `; latest recorded FAIL at base ${latest.base_commit}, tree ${latest.head_tree}; findings: ${findingIds(latest)}`
        : "";
    return `Review: unknown${failed}; run ${command}`;
  }
  const historical = store
    .reviewVerdictsForCard(card)
    .findLast(
      (row) =>
        row.verdict === "PASS" &&
        (row.base_commit !== key.baseCommit || row.head_tree !== key.headTree),
    );
  const history =
    historical === undefined
      ? ""
      : `; historical PASS at base ${historical.base_commit}, tree ${historical.head_tree}`;
  if (store.reviewPassed(card, key.baseCommit, key.headTree)) return `Review: satisfied${history}`;
  const review = store.latestReviewVerdict(card, key.baseCommit, key.headTree);
  const current = review === null ? "unknown" : `unmet; findings: ${findingIds(review)}`;
  return `Review: ${current}${history}; run ${command}`;
}

function verificationLine(
  card: string,
  store: Store,
  { key, repoKey }: VerifyKey,
  stage: "static" | "full",
): string {
  const label = stage === "static" ? "Verification" : "Full verification";
  const command =
    stage === "static"
      ? `devd verify --card ${card} --check .devd/check.json`
      : `devd verify --full --card ${card}`;
  const result =
    key === null
      ? null
      : store.getVerification(CardId.parse(card), key.baseCommit, key.headTree, stage, repoKey);
  // The ship gate also checks carry and head state, which this renderer cannot call.
  const status = result?.passed === false ? "unmet" : "unknown (ship carry readiness unavailable)";
  return `${label}: ${status}; run ${command}`;
}

async function deliveryLines(card: string, store: Store): Promise<string[]> {
  const commit = store.landingCommit(CardId.parse(card));
  if (commit === null || store.getCard(CardId.parse(card))?.merge_time == null)
    return [
      `Landing: unknown; run devd ship ${card}`,
      "Delivery: unknown; the card has not landed",
    ];
  const verdict = store.getPmvVerdict(card, commit);
  const refusal = await pmvRefusal(
    { ledger: { landingState: async (id) => ok(landingState(store, id)) } },
    card,
  );
  const delivery =
    verdict === null
      ? "Delivery: unknown; devd verifies the landing once the landed environment shows its commit"
      : refusal === null
        ? "delivery complete"
        : "Delivery: incomplete; the failed criteria go back to the card's Engineer";
  return [`Landing: ${commit}`, delivery];
}

export async function renderContinuation(
  card: string,
  store: Store,
  key: Key | null,
  verify: VerifyKey = { key, repoKey: "" },
): Promise<string> {
  const lines = ["Continuation facts:"];
  const text = store.latestCardText(card);
  if (text !== null) lines.push(`Card ${card}: ${text.title}\n\n${text.description}`);
  lines.push(
    reviewLine(card, store, key),
    verificationLine(card, store, verify, "static"),
    verificationLine(card, store, verify, "full"),
    ...(await deliveryLines(card, store)),
  );
  return lines.join("\n");
}
