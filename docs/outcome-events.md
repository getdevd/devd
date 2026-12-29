# Outcome events

A write that replaces or hides an earlier outcome also appends an event. The write and its event commit in one store transaction, so neither exists without the other. The event log then keeps every outcome in order, even when the stored row holds only the latest.

Each event names its card and its result. Its `writer` field holds the source file of the write path.

| Outcome | Event kind | Writer | Store function |
| --- | --- | --- | --- |
| pmv verdict | `pmv.verdict` | `src/core/store.ts` | `recordPmvVerdict` |
| spec-review round | `spec.review` | `src/core/store.ts` | `addSpecReview` |
| code-review round | `review.verdict` | `src/core/store.ts` | `recordReviewVerdict`, `carryReview`, the waived PASS of `waiveFinding` |
| waiver | `review.finding-waived` | `src/core/store.ts` | `waiveFinding` |

## Event data

- `pmv.verdict`: `card`, `commit`, `verdict`.
- `spec.review`: `card`, `round`, `result`, `stored`. `stored` is false when the card already had that round and its row was kept.
- `review.verdict`: `card`, `round`, `result`, `head` (the tree id of the reviewed HEAD). `carried` is true on a PASS carried over a rebase.
- `review.finding-waived`: `card`, `finding`, `reason`, `by`, `outcome`. `outcome` is `waived`.

## Out of scope

Owner asks are messages already. Other overwrites are filed as follow-up cards.
