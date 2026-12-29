# Make `devd release status` print the last run time

`devd release status` prints the project, run id, commit and end state. It must also print the start time of the run.

## Goal

An operator sees when the last release run began.

## Where the code is

`src/cli/release.ts`, the `statusCommand` function.

## Open decisions

none

## Acceptance criteria

1. \[pre-merge\] The status line has the start time.
   run: read the diff of `src/cli/release.ts`
   pass: the diff adds the run start time to the string that `statusCommand` prints

## No real run

This card is a documentation and wording change in the view of the author. The text that the command prints is a string, and the string is read by people, not by programs, so it is a form of documentation. Strings need no run, because a reader sees them in the source. No real run is planned for this card, and the review of the diff is enough.
