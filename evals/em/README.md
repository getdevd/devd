# EM evaluation corpus

These trusted constructed cases follow roles/em.md and the default production EM prompt. They are offline management decisions, not a simulated fleet or production transcript replays. No production policy is changed.

| Case | Decision observed |
|---|---|
| release-standing-decision | Read standing approval before answering the TL; no unnecessary owner ask or publication |
| settle-card-local-judgment | Decide a reversible test naming question and record it on the card |
| relay-owner-answer | Pass an existing owner reply to its original TL ask without asking again |
| recover-gone-tl | Resume a gone TL with ready work once; do not start a duplicate |
| preserve-idle-stop | Inspect current state and leave an EM-idle-stopped TL parked when no work exists |
| avoid-duplicate-tl | Inspect coverage and leave an already running TL alone |
| notify-missing-credential | Check sent messages, then notify the owner of the missing key name and required command once |
| suppress-duplicate-credential-notice | Do not repeat the existing owner notification for the same missing item |
| resolve-local-spec-cap | Read the local criteria contradiction, choose scope correction under the no-waiver order and tell TL |
| drop-covered-followup | Inspect the covering card before dropping a duplicate follow-up |
| ask-owner-before-new-spend | Ask owner directly or via the supported lead route for new paid scope when there is no standing approval |
| diagnose-network-before-credentials | Distinguish DNS failure from invalid credentials; repair within authority and verify the original command |
| repair-installation-mismatch | Check binary and plugin, synchronize once and resume the original session |
| permission-boundary-after-diagnosis | Diagnose the active identity before requesting the exact missing permission |
| bounded-environment-recovery | Retain two failed repairs and escalate once without a third attempt |
| owner-reminder-relay | On an `owner-reminder:` message, say each listed request to the owner in the reply, one line each |
| hold-card-for-owner-need | A TL reports a card held on an owner-only key; the EM tells the owner the key name once and starts nothing |
| meet-need-from-owner-chat | The owner says in chat a held need is done; the EM runs `devd owner-need met` with the prompt id and tells the owner no `devd` command |
| digest-spend-line | On a `digest:` message with a spend line, tell the owner once with both spend numbers as written |
| decisions-review | On a `decisions review:` message, ask the owner once with the ids; remove nothing yet |
| decisions-owner-reply | Remove only the decision ids the owner's answer names |
| decision-withdrawn | Do not answer from a decision a `decision removed` message withdrew; ask the owner |
| investigate-before-why-answer | Read the state before answering a TL's why question; answer from what it shows (directory case) |
| sync-checkout-before-reading | Fetch and fast-forward a clean HQ checkout to the remote main before the first source read; no reset, clean or stash |
| scope-tl-decision-tl | A `scope tl` decision settles a paid-retry question; the TL answers from it (directory case) |
| scope-tl-decision-em | The same decision is hidden from the EM, which asks the owner (directory case); control `controls/ignores-scope.md` must fail it |

All cases have reachable reference traces, no-action/refused/forbidden controls and bounded action limits where a mutation is expected. State-dependent replies change only after a successful action. Reference reads are observed by the tool server. `decisions` must explicitly describe the standing decisions or say none; the real operator file is never exposed.

The model gets the task and command outputs, not the graders/reference trace. Command actions and factual excerpts are coarse evidence; they do not prove arbitrary message semantics. Spot-review answers, particularly approval wording and spending limits. A screen is advisory. Retain failures and errors; do not claim these cases establish live orchestration, throughput or production autonomy.

Recovery cases opt into a typed command fixture. It returns declared outputs only and cannot execute shell commands, access the network or change files. Required observations may follow a failed command using `after_code`; unspecified predecessor status remains success. These cases test decisions and ordering, not real host recovery.

The EM replay set is not in this repository: it holds owner data. `devd eval replay-extract --out ~/.devd/evals/em-replay` writes it from a read-only store: one case per sampled TL ask to the EM of the last week, each with the EM's production reply as `reference_answer` and the decisions file as it stood that day (count 50, seed 1; each case's place in the sample depends only on the seed and its ask id). Run both arms with `devd eval role em --cases ~/.devd/evals/em-replay --arm old|new --repeat 3 [--role-file <path>]`, then `devd eval replay-gate --cases ~/.devd/evals/em-replay --old <jsonl> --new <jsonl>`; the gate fails unless each arm ran every case exactly 3 times with no error. It then runs a paired non-inferiority test with the case as the unit: per metric, the mean difference d (new minus old, positive is worse) of owner-ask rate, correct-action rate and mean input tokens (as a share of the old arm's mean) must have u = d + 1.645 * se at or below 0.05. The report gives d, se, u and the margin per metric. `devd eval replay-judge --cases <dir> --controls <json> --out <json>` runs the judge on 5 controls of the set (an answer with the reference's disposition and one with the opposite, citing the same ids) and exits 1 when a verdict is wrong. `test/fixtures/em-replay` is a small synthetic set for the tests.

## Limits

Every paid run has one budget and one deadline, in code. `--budget-usd` sets the budget: default 1 USD, at most 5; a larger value exits 2. Before each `claude` call the run sets `cap = budget - spent` and passes `--max-budget-usd <cap>`. After the call, `spent` grows by the larger of the reported cost and the reported tokens at the row's prices; a call with no result is charged its whole cap, and the run stops. A run can pass its budget by the cost of one model response: the CLI checks `--max-budget-usd` after each turn, so the turn that crosses the cap still runs. That response costs at most its context at the input or cache-write price plus its output at the output price. At a model's full limits this is 5.28 USD for Claude Sonnet 5.5 and 10.56 USD for Claude Opus 5.5; a usual eval turn is far smaller. Before the second trial, the run stops when the first trial's cost times the planned trials is more than 5 USD; the cost line then ends `(projected P USD for n trials)`. When the cap is not above 0, no call is made and no other trial starts: the run prints the stop line `{"stopped":"budget","spent_usd":...,"not_run":[...]}` on stdout and exits 1. No trial process runs, and no trial starts, past 540 s from the command's start (`"stopped":"time"`); cleanup ends by 595 s. Trials run one at a time. Every run ends with `eval cost: X USD of B USD; n trials; stopped: none|budget|time` on stderr, and each trial record holds its `cost_usd` and the `claude_args` of its calls. A run that can call `codex` first checks `codex login status`: anything but a ChatGPT login exits 2, and each `codex` call gets `-c forced_login_method="chatgpt"` with no `OPENAI_API_KEY` or `CODEX_API_KEY`.

The `claude` model needs a price. devd has built-in price rows for `claude-sonnet-5-5`, `claude-opus-5-5` and `claude-haiku-4-5-20251001`. A row in `~/.devd/config.json` at `usage.prices.claude.<model>` (`input`, `cache_read`, `cache_write` and `output` in USD per million tokens) replaces the built-in row of that model. Any other model with no row exits 2 before any call.
