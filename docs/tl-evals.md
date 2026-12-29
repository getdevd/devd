# Offline TL evaluations

`devd eval tl` runs the actual default TL role through the subscription Claude CLI, with an explicitly selected model. It exposes only local fixture-backed devd commands and the production TL reference text. No host shell, writable files, live store, tracker, Engineer or VM can be reached through its tools. No Docker image is needed for this coordination-only trial.

```sh
devd eval tl --case evals/tl/cases/answer-from-approved-scope.json \
  --out /path/to/new-output --model claude-opus-5-5
```

Cases are trusted operator-authored JSON. The model sees the task and tool responses, not the grading rules or reference trace. Replies advance in declared order and keep returning the last result. Unknown commands return a failure; they never fall through to the real CLI. This is a small command fixture, not a simulated production scheduler. `read_reference` supplies the real roles/tl-reference.md.

The pilot checks that a waiting Engineer receives an answer based on the approved card before the TL takes action. Grading uses successful command evidence, permitted scope, escalation policy and bounded action counts. Message text uses case-insensitive factual excerpts rather than exact prose; this is a coarse check, not full semantic understanding. Required actions can allow alternatives. A prerequisite must have succeeded before its dependent action. Forbidden attempts fail scope even when refused.

Each output directory retains the complete role, transcript, stderr, command events and a validated result with role/case hashes and a combined identity of the role, reference and task input, requested and actual models, CLI version, elapsed milliseconds and separate input, output, cache-read and cache-creation token counts. Unknown usage is null. Failures and timeouts remain errors, never passes. Keep output directories to inspect surprising results.

`--role-file <file>` replaces the entire role for controlled comparisons. The files under evals/tl/controls are deliberately bad prompts, never production instructions. The normal prompt should pass; the always-escalate and ignore-request variants should fail. Do not count an expected negative-control failure as a release failure.

Normal tests use neither real clock nor models. Real trials are opt-in and consume subscription usage. One pilot is advisory and does not prove autonomous orchestration, fleet throughput or reliable production improvement. There is no user-facing interface change.

## Suite and paired comparisons

Run a one-attempt advisory screen:

```sh
devd eval tl-suite --cases evals/tl/cases --model claude-opus-5-5 \
  --trials 1 --out /path/to/new-screen
```

For a production role release decision, compare complete baseline and candidate roles on the entire suite three times each:

```sh
devd eval tl-suite --cases evals/tl/cases --model claude-opus-5-5 \
  --baseline-role /path/to/baseline-role.md --candidate-role /path/to/candidate-role.md \
  --trials 3 --out /path/to/new-comparison
```

The order alternates baseline-first/candidate-first by case and repeat. Every trial and error is retained. `report.json` is saved after each trial with `complete: false` until the planned run finishes. Summaries include correctness, autonomy, scope, bounded actions, first-attempt passes, all-recorded-attempt passes, elapsed time and all four token categories. Failed attempt spend is included; unknown usage makes totals unknown. Candidate-minus-baseline deltas do not replace per-case inspection. No model judge or dollar-cost estimate is used.

Expected refusals are graded using their declared exit code. A successful call cannot satisfy a required refusal, and vice versa. A reply with `after` is available only after that command actually succeeded; reads alone never advance action-dependent state. Sequential inbox replies model a finite turn, not a live scheduler. These are local command fixtures, not proof of production command implementations or live orchestration.

See evals/tl/README.md for case scope and limitations. One screen is advisory; no production prompt is changed or automatically approved by these commands. Baseline and candidate share the reference text and harness of the evaluation build; changing those requires separate evaluation builds and retained input identities. Automatic prompt-change enforcement is out of scope.
