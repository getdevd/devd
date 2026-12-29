# Fix a typo in the messages guide

The messages guide says `devd instal`. It must say `devd install`.

## Goal

The guide shows the right command name.

## Where the code is

`docs/messages.md`, line 12.

## Open decisions

none

## Acceptance criteria

1. \[pre-merge\] The guide file is the only file that changes.
   run: `git diff --name-only origin/main`
   pass: the output is exactly `docs/messages.md`, and `git grep -c "devd instal\b" docs/messages.md` finds none

## No real run

The change edits one line of prose. No code path runs it. The closest check is the diff of the changed file list.
