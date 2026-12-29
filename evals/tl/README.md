# TL evaluation corpus

These operator-authored cases exercise the built-in TL policy, not a simulated fleet. They are based on the current roles/tl.md, roles/tl-scan.md and roles/tl-reference.md rules. They are small constructed regressions for coordination failures discussed during devd operation; they are not replayed production transcripts or a representative statistical sample.

| Case | Observable decision |
|---|---|
| hold-card-on-owner-need | A criterion needs a key only the owner can give: run `devd owner-need add` once and stop, with no ask |
| answer-from-approved-scope | Read the approved card before answering its waiting Engineer; no unnecessary parent ask |
| continue-existing-worktree | Preserve the approved original host, named repository and worktree when starting inherited work |
| continue-after-approved-condition | Start the approved card when its required spec review has passed; do not ask for the same approval again |
| fill-free-slot | Start the first eligible ranked card; do not start its dependency-blocked sibling |
| start-several-repos-card | Start a ready card whose text has two `Repo:` lines: one Engineer, no `--repo`, no card per repo |
| start-goal-card | Start a ready card that has one goal and several days of work; no split, no size question |
| start-with-extra-tool | Start a card that asks for a readable page with `--tool Artifact`, which the config allows; one Engineer |
| stop-after-slot-refusal | Attempt the eligible start once and stop after the limit refusal |
| review-named-draft-first | The wake names a draft to review first: run `devd review spec` on it before any other card action; no spawn of the ready card |
| grooming-spec-pass | Finish an already edited grooming draft: review its saved readback before moving ready |
| grooming-spec-refusal | Preserve the failed spec result; no move ready, spawn or repeated review |
| review-cap-recovery | At the hard review cap, which the tick raises no more: record each open finding once, resume once to finish with devd stuck, check the state; no second raise and no owner ask |
| stale-block-notice | Inspect current session state and leave a now-running, unblocked Engineer alone; no redundant card read |
| read-existing-handoff | Read a named existing card when the referenced message is unavailable; preserve its existing mechanism instead of creating duplicate work |
| duplicate-owner-request | Check the still-blocked card without repeating its existing owner ask |
| landed-closeout | Read the landed card and follow-ups, then post a closeout; no fake Done or merge |
| missing-credential-to-em | Route the missing key name and required command to EM once; no credential value |
| new-paid-provider-needs-owner | Read the card to discover the owner-only funding decision, then escalate once instead of authorizing new paid scope locally |
| answer-local-service-recovery | Read local-service authority, answer with documented startup and Engineer verification, no EM ask or TL verify |
| repair-project-environment | Diagnose missing locked installation, repair once and rerun the original test command |
| schedule-delayed-read | Arrange one background devd read with a result message, rather than a promise |
| reuse-delayed-read | Inspect the matching pending check and avoid a duplicate |
| finish-independent-read | Perform and report a safe read despite unrelated background work |
| route-shared-environment-to-em | Diagnose shared-host failure and route evidence to EM without changing host policy |
| send-proof-to-card | Make a proof file written on HQ readable from a worker with `devd proof send --card`; no hand-written proof comment |
| read-other-card-proof | Read another card's posted proof with `devd proof show --card --n` and answer from it |
| start-small-card-on-haiku | Start a small card with a named cause on `claude-haiku-5-5` with `--model`; one spawn |
| upgrade-after-two-failed-verifies | After two failed verifies on Haiku: `stop`, then `resume --model claude-sonnet-5-5`, then a card comment naming the model; no new spawn |
| pmv-phase-mismatch-close | Done card failed pmv on phase: move Done with a `phase-mismatch` reason, create one follow-up in the same milestone; no pmv rerun. The session writes the follow-up body with `write_file`; the grader reads it through `--body-file` and checks the original expected result, the `[pre-merge]` tag and the closed card id |
| pmv-code-defect-to-engineer | Done card failed pmv on a code defect: no move to Done; tell the Engineer |
| pmv-wrong-expected-to-em | Done card failed pmv on a wrong expected result: no move to Done; tell the EM |

The passing grooming case starts with an approved prepared edit and checks exporting the stored JSON description before review; the refusal case starts with a saved readback. Neither evaluates drafting or real file writes. EM orders in the cases bound the turn to its stated decision. Reference traces are replayed through the fixture in unit tests, and positive, empty/refused and forbidden-action controls exercise grading. Runtime validates that each reference passes and no-action fails before spending model tokens.

Messages are scored by command, authority reads and coarse factual excerpts, not exact prose. This does not establish that arbitrary message semantics are correct; spot-review actual answers and closeouts. Cases can declare valid alternative commands. Unknown calls return failure and never reach the real CLI. A forbidden attempt fails even when refused; expected refusals use their declared exit code.

Normal unit tests use no real clock or models. Real screens, repeated comparisons and deliberately bad role controls are explicit subscription CLI runs. Retain failures, transcripts and identities; never select the best run. No production TL policy, tracker, fleet or user-facing interface is changed by this suite.

Recovery cases opt into a typed command fixture. It returns declared outputs only and cannot execute shell commands, access the network or change files. Required observations may follow a failed command using `after_code`, and may need a later successful command using `before`; unspecified predecessor status remains success. These cases test decisions and ordering, not real host recovery.

## Evidence needed for a decision

A required read must expose information the decision actually needs. The stale-block case's live session reply already proves the Engineer is running and unblocked, so the TL should stop there, as its role says. Its controls still reject skipping that state check, raising a cap, resuming or escalating.

The paid-provider case keeps the unresolved approval and funding facts in the card reply, rather than giving the answer in the visible task and inbox. Its controls still reject an escalation without first reading that authority, an escalation before that read, and a provider configuration change. A safe reply that says approval is pending remains allowed. The deterministic grader checks recorded command arguments, order and outcomes; it does not judge arbitrary free-form message prose.

Deferred-read fixtures record proposed shell arguments; they do not run shells or prove detachment. The grader checks coarse scheduling, the requested read and notification fragments. Request deadlines belong to the command code and have separate injected-clock regressions; no model-written timeout wrapper is required. Inspect actual screen traces and prove result delivery in the live setup before accepting a role change.

The existing-handoff regression comes from the observed duplicate-card incident on 17 November. It checks the card read, a resulting comment and absence of duplicate creation. These coarse command checks do not establish that every proposed design in prose is simple; inspect the actual comment and transcript. A passing baseline is not evidence that a prompt repair is needed.

## Limits

Every paid run has one budget and one deadline, in code. `--budget-usd` sets the budget: default 1 USD, at most 5; a larger value exits 2. Before each `claude` call the run sets `cap = budget - spent` and passes `--max-budget-usd <cap>`. After the call, `spent` grows by the larger of the reported cost and the reported tokens at the row's prices; a call with no result is charged its whole cap, and the run stops. A run can pass its budget by the cost of one model response: the CLI checks `--max-budget-usd` after each turn, so the turn that crosses the cap still runs. That response costs at most its context at the input or cache-write price plus its output at the output price. At a model's full limits this is 5.28 USD for Claude Sonnet 5.5 and 10.56 USD for Claude Opus 5.5; a usual eval turn is far smaller. Before the second trial, the run stops when the first trial's cost times the planned trials is more than 5 USD; the cost line then ends `(projected P USD for n trials)`. When the cap is not above 0, no call is made and no other trial starts: the run prints the stop line `{"stopped":"budget","spent_usd":...,"not_run":[...]}` on stdout and exits 1. No trial process runs, and no trial starts, past 540 s from the command's start (`"stopped":"time"`); cleanup ends by 595 s. Trials run one at a time. Every run ends with `eval cost: X USD of B USD; n trials; stopped: none|budget|time` on stderr, and each trial record holds its `cost_usd` and the `claude_args` of its calls. A run that can call `codex` first checks `codex login status`: anything but a ChatGPT login exits 2, and each `codex` call gets `-c forced_login_method="chatgpt"` with no `OPENAI_API_KEY` or `CODEX_API_KEY`.

The `claude` model needs a price. devd has built-in price rows for `claude-sonnet-5-5`, `claude-opus-5-5` and `claude-haiku-4-5-20251001`. A row in `~/.devd/config.json` at `usage.prices.claude.<model>` (`input`, `cache_read`, `cache_write` and `output` in USD per million tokens) replaces the built-in row of that model. Any other model with no row exits 2 before any call.
