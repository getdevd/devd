## Goal
Let `report` print its result as JSON, so a script can read it.

## Why
A script that reads the report today must parse the plain text table.

## Acceptance criteria

1. [unit] `report --json` prints one JSON object with the keys `rows` and `total`.
2. `report --json` exits with code 1 and prints an error to stderr when the data file is missing.
3. [e2e] `report` without `--json` prints the same table as before.
