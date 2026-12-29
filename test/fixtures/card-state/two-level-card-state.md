## Two-level card state

`card_state` replaces `card_phase` as the row of a started card. The sections below that name
`card_phase` keep their text; read each as the `card_state` row of the card. The first slice is
the spec gate. It stores the revision of the card text and the revision that passed the spec
review, so every reader of "the current text has a passed spec review" reads one comparison.

A card has two levels: a state and a substate. The first slice writes only these places:

- `draft/unreviewed`: the current text has no spec review, or it changed after one.
- `draft/spec-failed`: the current text has a failed spec review, or a split or scope decision
  cleared the pass.
- `ready/queued`: the current text has a passed spec review.

The rule: devd's own row is the truth. The stage of the tracker is an observed value that the tick
reads and compares; it never sets the state. `spec_rev` equal to `text_rev` means a passed review
of the current text. `spec_rev` is kept when the text changes, so the number of the last pass stays
visible, and it is cleared by a split or scope decision.

```sql
CREATE TABLE IF NOT EXISTS card_state (
  card_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('draft', 'ready')),
  substate TEXT NOT NULL CHECK (substate IN ('unreviewed', 'spec-failed', 'queued')),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  text_rev INTEGER NOT NULL CHECK (text_rev >= 1),
  spec_rev INTEGER CHECK (spec_rev IS NULL OR spec_rev >= 1),
  text_sha TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (state = 'draft' AND substate IN ('unreviewed', 'spec-failed'))
    OR (state = 'ready' AND substate = 'queued')
  )
) STRICT;
CREATE TABLE IF NOT EXISTS state_log (
  entity TEXT NOT NULL CHECK (entity IN ('card')),
  key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  from_state TEXT,
  from_substate TEXT,
  to_state TEXT NOT NULL CHECK (to_state IN ('draft', 'ready')),
  to_substate TEXT NOT NULL CHECK (to_substate IN ('unreviewed', 'spec-failed', 'queued')),
  cause TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (entity, key, seq)
) STRICT;
```

`advance(entity, key, expectedSeq, to, cause, patch)` is the one function that changes a row. It
compares `expectedSeq` with the stored `seq`. On a mismatch it writes nothing and returns the
current row. It checks `to` against the static transition table of the entity and throws for a
change that the table does not list. In one transaction it updates the row, raises `seq` by 1 and
writes one `state_log` row with the cause. No other code writes `card_state`.

The writers around it are two handlers. The card-text handler runs inside `saveCardText`: a text
with a new hash raises `text_rev` by 1, stores `text_sha`, and moves a passed or failed card to
`draft/unreviewed`. The spec-review handler applies a verdict only to the `text_rev` that the
review read.

The later card adds the return-state fields. They are not part of the SQL above: `return_state`,
`return_substate` and `return_seq`, which hold the place a card goes back to after a hold.

