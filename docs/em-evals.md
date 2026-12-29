# Offline EM evaluations

`devd eval em --case evals/em/cases/release-standing-decision.json --out /path/to/new-output --model claude-opus-5-5` runs the actual default EM role through the subscription Claude CLI. It reuses the isolated TL evaluation runtime and typed reporting. No live store, fleet, tracker or host shell is exposed.

Cases declare `role: "em"` and a trusted fixture `decisions` string. `read_reference` returns that local decisions.md, never the operator's real decisions or credentials. With the argument `file` set to `roles/em-reference.md` it returns the EM reference file of the run's own revision, and the call is logged with that path. Its read is logged so a required decision read before an answer is observed, not inferred from answer text. Command outcomes and bounded actions determine grades. Message excerpts are coarse factual checks, not full semantic scoring.

Each trial retains its complete role, decisions reference, task input, case, transcript, answer text and command evidence; typed results include role, model, identities, elapsed time and all four token categories. Errors remain errors, unknown usage stays unknown. `--role-file <file>` replaces the complete role for controlled comparisons; deliberately bad prompts under evals/em/controls should fail. Unit tests use no model or real clock.

The pilot checks answering a release question from the standing default yes without unnecessary owner escalation or publication. It does not approve any real release. This advisory offline evaluation does not prove live management or fleet autonomy. No production policy or user-facing interface changes.

## Suite and comparisons

Run an advisory screen with `devd eval em-suite --cases evals/em/cases --out /path/to/new-screen --model claude-opus-5-5 --trials 1`.

For a role-change decision, use the whole corpus with `--trials 3 --baseline-role /path/to/baseline.md --candidate-role /path/to/candidate.md`. These are complete role replacements. Order alternates by case/repeat, every attempt and error is retained, and `report.json` remains `complete: false` until finished. The typed report names the role, summarizes correctness, autonomy, scope, bounded actions, first/all-attempt passes, time and all four token categories, and reports candidate-minus-baseline deltas. Missing usage is unknown, not zero. Do not select the best repeat.

EM and TL suites use the same implementation; wrong-role or mixed-role corpora are refused before model calls. See evals/em/README.md for case scope. These constructed coordination cases are not production transcript replays or a statistical sample. Inspect actual answers alongside grades; coarse factual excerpt scoring does not understand arbitrary prose. Baseline/candidate runs share the reference text and harness of this build; changing those requires separate builds and retained input identities. No model judge, dollar-cost estimate or automatic prompt-change approval is included.
