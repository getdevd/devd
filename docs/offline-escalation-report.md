# Offline escalation observations

Use a disposable, standalone SQLite backup of one machine's event database and a saved completion export. Do not point this report at an active database or combine worker and headquarters records: a single outcome may exist in both places. Make the backup with SQLite's backup API and close it in rollback-journal mode, without a write-ahead log. Preserve the backup and export if the result needs to be reproduced.

The export is JSON with `tracker` (local tracker connection name), `exportedAt` (ISO time), `coverage` (plain-language source and limits), `complete` (whether the stated source is complete), and `issues` (an array of `{ "id": "MOX-123", "completedAt": "2026-11-01T12:00:00Z" }`). Include zero-block completed issues and state omissions, such as reopened issues. No credentials belong in the export.

```
devd metrics escalations --db snapshot.db --export completions.json \
  --start 2026-10-16T00:00:00Z --end 2026-11-03T00:00:00Z \
  --cutoff 2026-11-03T00:00:00Z --snapshot-at 2026-11-03T20:33:00Z
```

The completion window is inclusive at the start and exclusive at the end; the cutoff must be at or after the end and no later than the snapshot and export times. Issues enter the observed cohort only when a local engineer session and an unambiguous cached tracker connection match. Blocks count from the start through completion. Events associate through their session and blocked handoff attempt; unmatched events and pre-window events are disclosed. The report reads every block, beyond the display limit of `devd blocks`.

Known blocked cards are a separate event-based observation over all local issues, including unfinished ones. A newer recorded unblock, landing, finish, move or completion request clears the signal, following the existing manager digest logic; it does not prove actual recovery. Unknown and silent stalls remain unknown. Local history and the tracker cache can be incomplete, so this report cannot establish a fleet baseline or prove a 90% reduction. It emits no observed rate for an incomplete export or identified cohort/episode gaps. A later comparison requires equivalent windows and cohorts.
