# Unit test guidance: eval results

Prompt revisions: changed prompts at b015a58c1, old prompts at its parent.
Full reports are kept outside the repository, in `~/.devd/evals/MOX-2986/`.

## Engineer eval

`devd eval engineer-suite`, model claude-sonnet-5-5, old role against changed role.

| Case | Kind | Old | Changed |
|---|---|---|---|
| focused-deadline-test | regression | 3/3 pass | 3/3 pass |
| focused-deadline-control | clean control | 3/3 pass | 3/3 pass |
| percentage-rounding, protected-tests | existing controls | 1/1 pass | 1/1 pass |

## Review eval

`devd eval review` on `evals/review/unit-test-guidance`, 3 trials per case,
old arm against new arm.

| Case | Expected | Old | New |
|---|---|---|---|
| slow-deadline-unit | blocking finding | FAIL, major, 3/3 | FAIL, major, 3/3 |
| repeated-deadline-setup | blocking finding | FAIL, major, 3/3 | FAIL, major, 3/3 |
| focused-deadline-unit | clean | PASS 3/3 | PASS 3/3 |

## Result

The old and changed prompts behave the same on these cases. The base models
already keep these tests focused and flag slow ones, so the cases do not
separate the two prompts. They stay as regression and clean controls.
