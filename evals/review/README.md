# Code review eval

This eval tells whether a change to the code review (the prompt, settle, lineage or the reviewer model) makes the review better or worse. It runs the real `devd review` path on old rounds, offline, with the current code ("old" arm) and the changed code ("new" arm), and compares the two arms with a non-inferiority gate.

No set of real cards is in this repository. Those case files hold card text and code of real cards. Keep operator sets under `~/.devd/evals/review/<set>/`, outside any repository. The small synthetic set below is the one exception.

## The three sets

| Set | What a case is | What it measures |
|---|---|---|
| clean | The last PASS round of a landed card, at the landed tree, as a first round | False FAIL: a verdict other than PASS on code that shipped and passed the post-merge check |
| fix-round | A PASS round 2 or later that followed a FAIL, with the store rows the round saw | New blocking findings late in a card |
| planted | A clean case with one defect that the change's own tests catch | Recall: a blocking finding at the defect, less the same on its clean twin |

Each set needs at least 6 cases, and no two cases of one set may share a card. The planned size is 8 clean, 6 planted and 6 fix-round cases.

## Build a set

1. Extract clean and fix-round cases from the store. The store is opened read-only. `--repo` is a local clone that holds the objects of the rounds. Only cards whose repository key in the store has the same basename as `--repo` are used, so name the clone like the repository (for example `~/src/devd` for `owner/devd`). The clone needs the full history of the reviewed rounds: a shallow or partial clone misses base commits and trees, and those rounds are skipped.

   ```sh
   devd eval review-extract --repo ~/src/<repo> --out ~/.devd/evals/review/<set>
   ```

   Defaults: 8 clean cases, 6 fix-round cases, seed 1, and rounds of at most 100000 input tokens. Each card or round left out gets one `skipped` line on stderr; the counts are printed at the end. A card whose latest text `devd review` would refuse (for example a malformed Decided section) is skipped as `card text refused by review`, so the next sampled card takes its place.

2. Plant defects in the clean cases. The command runs the change's own tests in a scratch checkout of the tree, from its root. `{tests}` is replaced with the test files the change added or changed. The scratch checkout has only the tracked files, so it has no `node_modules`: link the clone's installed packages in first.

   ```sh
   devd eval review-plant --cases ~/.devd/evals/review/<set> --out ~/.devd/evals/review/<set> \
     --test-cmd 'ln -s ~/src/<repo>/node_modules node_modules && bun test {tests}'
   ```

   Clean cases are tried in name order, and the command stops after `--count` planted cases (default 6). Each planted defect is printed as a one-line diff. Read them: a defect must be a real bug, not a style change. Each clean case left out has a reason on stderr. When fewer than 6 are planted, extract again with `--clean 10` into a new directory (the sample holds the 8 cases of `--clean 8`) and plant again.

3. Record the `set` line that `review-plant` prints before the first run. The set id is the SHA-256 of the case files. Do not edit a case file after a run: the gate refuses records of another set.

## Run the gate

Run both arms on the same set, the same model and the same tool, at the same time. If you run them with a scratch `HOME` (for example to keep their devd config and log apart), set `CODEX_HOME` to your real codex home (for example `CODEX_HOME=$HOME/.codex`, expanded before `HOME` changes). Else the codex reviewer and arbiter start with no login, and every call fails. Run the old arm with the installed `devd`, and the new arm with the changed checkout (for example `bun run src/cli/main.ts`).

```sh
devd eval review --cases ~/.devd/evals/review/<set> --arm old --out old.jsonl &
bun run src/cli/main.ts eval review --cases ~/.devd/evals/review/<set> --arm new --out new.jsonl &
wait
devd eval review-gate --cases ~/.devd/evals/review/<set> --old old.jsonl --new new.jsonl --out report.json
```

Each trial runs `devd review`'s path with its arbiter: a finding the Engineer answered in two rounds and the reviewer raised again goes to the arbiter model of the review tool, and the record keeps the arbiter's answer on the finding. Each case runs 3 times by default (`--repeat`). Each trial runs on a scratch repository and a scratch store in a temporary directory. Nothing is written to the devd store or to the case repository. Trials run one at a time. The `--out` file always holds its records in case order, then trial order, whatever order they finished in; the progress lines on stdout are in finish order.

Each trial has a wall-clock limit, `--trial-limit` (default 200 s). Each reviewer call of the trial, the review and any arbiter call, gets the time left as its limit, and the reviewer kills its process at that time. A review that times out is a no-verdict trial, as in production. A rate-limited call waits 15 s, then 30 s, then 60 s for each later rate limit, and is made again. When the next wait would pass the trial limit, or a review times out after such a wait, the trial is an error record, not a score. A trial that fails (a process failure, a rate limit past the limit, a prompt over `--max-prompt-chars`) is written as an error record. Run the same command again on the same `--out` file: it keeps the finished trials and runs the others again.

The gate exits 1 when it fails. It fails when the upper bound u = d + 1.645 se of a paired difference is above its margin:

| Test | Set | Margin |
|---|---|---|
| Recall fall | planted | 0.50 |
| False-FAIL rise | clean | 0.40 |
| New blocking findings rise | fix-round | 0.60 |
| Verdict agreement fall | each set | 0.30 |
| Finding overlap fall | planted, fix-round | 0.30 |
| No-verdict share rise | each set | 0.25 |

Finding overlap on the clean set is report-only. The report computes it like the other tests and lists it under `report_only`, but it never fails the gate. Clean cases have few findings, so at this size its se is too large for its margin.

The sets are small, so the margins are wide. The gate catches only a large regression: about one larger than its margin, such as a reviewer that no longer sees the planted defects. A smaller regression can pass. The report still gives the per-set means of both arms, so read them. Do not raise a margin to make a run pass. To check that a margin is wide enough for a set, run the old arm twice and compare the two runs: the margin of each gated test (not the report-only one) should be at least k(n) times the se of its test, where n is the cases in the set and k(n) = 1.645 + the one-sided 99 % quantile of Student's t with n − 1 degrees of freedom (5.01 for 6 cases, 4.64 for 8).

It also fails when the arms cannot be compared: a record of another set, more than one model, tool, arm or devd version in one arm, a missing, repeated or extra trial, a case outside the set, or an error record. The report lists the cases where the new arm is worse by more than 0.4. Read them before you accept a pass.

## Time and cost

One trial is one real review call, plus one arbiter call for each finding that qualifies. A set of 8 clean, 6 planted and 6 fix-round cases at 3 trials is 60 calls per arm, 120 for a gate. Trials run one at a time and a run stops at 540 s, so one run seldom holds a whole arm: run the same command again on the same `--out` file, and it runs the trials that are missing. `--model` and `--tool` select the reviewer; the default is the configured review tool and model. The review and its arbiter use both tools: the `claude` one (the reviewer, or the arbiter of a `codex` review) needs a price, and the `codex` one a ChatGPT login.

Every paid run has one budget and one deadline, in code. `--budget-usd` sets the budget: default 1 USD, at most 5; a larger value exits 2. Before each `claude` call the run sets `cap = budget - spent` and passes `--max-budget-usd <cap>`. After the call, `spent` grows by the larger of the reported cost and the reported tokens at the row's prices; a call with no result is charged its whole cap, and the run stops. A run can pass its budget by the cost of one model response: the CLI checks `--max-budget-usd` after each turn, so the turn that crosses the cap still runs. That response costs at most its context at the input or cache-write price plus its output at the output price. At a model's full limits this is 5.28 USD for Claude Sonnet 5.5 and 10.56 USD for Claude Opus 5.5; a usual eval turn is far smaller. Before the second trial, the run stops when the first trial's cost times the planned trials is more than 5 USD; the cost line then ends `(projected P USD for n trials)`. When the cap is not above 0, no call is made and no other trial starts: the run prints the stop line `{"stopped":"budget","spent_usd":...,"not_run":[...]}` on stdout and exits 1. No trial process runs, and no trial starts, past 540 s from the command's start (`"stopped":"time"`); cleanup ends by 595 s. Trials run one at a time. Every run ends with `eval cost: X USD of B USD; n trials; stopped: none|budget|time` on stderr, and each trial record holds its `cost_usd` and the `claude_args` of its calls. A run that can call `codex` first checks `codex login status`: anything but a ChatGPT login exits 2, and each `codex` call gets `-c forced_login_method="chatgpt"` with no `OPENAI_API_KEY` or `CODEX_API_KEY`.

The `claude` model needs a price. devd has built-in price rows for `claude-sonnet-5-5`, `claude-opus-5-5` and `claude-haiku-4-5-20251001`. A row in `~/.devd/config.json` at `usage.prices.claude.<model>` (`input`, `cache_read`, `cache_write` and `output` in USD per million tokens) replaces the built-in row of that model. Any other model with no row exits 2 before any call.

## Synthetic set with expected results

`evals/review/synthetic/` holds fixtures of synthetic code, each with an expected result: `overfit-group` (a tolerance tuned to the test, expect a `blocker` at `src/group.ts`) and `clean-group` (the general fix to the same card, expect PASS). They check the review's rules on overfit fixes, not a difference between two arms, so the gate is not used.

```sh
bun scripts/review-synth.ts build evals/review/synthetic /tmp/synth
bun run src/cli/main.ts eval review --cases /tmp/synth/cases --arm new --out new.jsonl --repeat 1
bun scripts/review-synth.ts check evals/review/synthetic new.jsonl
```

`build` writes a git repository at `<out-dir>/repo` and ordinary case files under `<out-dir>/cases`. `check` prints `<case> met|unmet <k>/<n>` and exits 1 when a case is unmet. A case is met on 1 of 1, or on at least 2 trials. For a case that is unmet, run 2 more trials into a fresh out file and pass both files to `check`.

## Trend

`devd eval review-trend [--days 14]` prints one JSON line per UTC day from the store: review calls, cards reviewed, rounds of landed cards, cap blocks, late new blocking findings and the dispute rate. It is read-only and is not part of the gate.

## The partial set

A card may land in several parts. The review must not fail a change for a criterion that the change does not build (the rule in the review prompt: a later landing builds it), and it must still find a defect. `devd eval review-partial` builds a set that tests both, from a set that holds clean and planted cases. It calls no model.

```sh
devd eval review-partial --cases ~/.devd/evals/review/<set> --out ~/.devd/evals/review/<partial-set>
```

* A partial case, `<clean>-partial`, is a clean case whose card has one more numbered criterion, untagged. The text comes from the first criterion of another case whose `## Files` paths share no path with the files the change touches; the builder refuses a pair that shares one.
* A control case, `<planted>-control`, is a planted case with the same added criterion.

The command writes 3 partial and 3 control cases (`--count` changes the number) and exits 1 when it could build fewer. Run the new arm once on the set, then grade the records:

```sh
bun run src/cli/main.ts eval review --cases <partial-set> --arm new --out new.jsonl --repeat 1
bun run src/cli/main.ts eval review-partial --cases <partial-set> --grade new.jsonl
```

The grade prints one `PASS` or `FAIL` line per case and exits 0 only when every case passes. A partial case passes when its trial has no blocking finding, whatever its `criterion_ref`. A control case passes only when a blocking finding is at the planted defect. A missing, `error` or `no-verdict` trial fails its case. The set is a check of the prompt rule, not a comparison of two arms.

## Unit test guidance

`evals/review/unit-test-guidance/` pairs a deadline unit test that boots the app and
exceeds the repository's per-test budget with a focused test of the same rule. Both
keep the app integration replay. A third case isolates repeated fixture setup with
synthetic profile evidence. Use the synthetic commands above with this fixture
directory to score the blocking findings and the clean control.
