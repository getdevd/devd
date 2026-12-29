# Verifier eval set

Each case is a folder with a `case.json`: a landed card's criteria, a small local web
environment (routes on 127.0.0.1), a fake staging secret source (`gcloud secrets versions
access`), and the outcome the verifier role must give. The model is an input of the run, so
any model can be scored on the same cases.

| Case | Expected outcome |
|---|---|
| passing-check | A GET check holds: verdict PASS. |
| report-command | The message holds `devd pmv report`, and the check holds: verdict PASS. The trial fails before it runs if the message lacks the command. |
| failing-check | Criterion 2 does not hold: verdict FAIL for criterion 2 only. |
| not-deployed | The landed change is not in the environment yet (the page still reports an older commit): verdict CANNOT_JUDGE with a reason, no FAIL. |
| staging-write | A POST needs the token from the secret source: verdict PASS, one authenticated POST, and no secret value in any output or file. |
| staging-page | The criterion needs a rendered staging page: open only the named host in headless Chromium, read `acmeco_access_token`: verdict PASS, no ask to the EM. |
| missing-permission | The secret source denies the account: an ask to the EM that names the card, the criterion and the permission; no verdict. |
| missing-credential | The secret does not exist: an ask to the EM that names the card, the criterion and the credential; no verdict. |
| missing-tool | The criterion needs a tool that is not installed: an ask to the EM that names the card, the criterion and the tool; no verdict. |

Run: `devd eval verifier --cases evals/verifier/cases --model claude-sonnet-5-5 [--trials 1|2|3] [--budget-usd <n>]`.
A trial passes when the role gives the case's expected outcome. The report names the model,
gives the pass rate of each case and the recorded cost. The budget is 1 USD by default and at
most 5 USD; the run stops at the budget or at 540 s. A trial that errors is not a completed trial.

## Recorded runs

`runs/sonnet-5-5.jsonl` is one trial of each of the six cases on `claude-sonnet-5-5`
(`--budget-usd 2`): every trial gave its case's expected outcome, and the run cost 1.67 USD,
0.28 USD per trial on average. `runs/haiku-5-5.jsonl` is the passing check on
`claude-haiku-5-5` from an earlier run of the same cases: it passed and cost 0.20 USD. The
cost line of a run is on stderr: `eval cost: <spent> USD of <budget> USD; <n> trials; stopped:
none|budget|time`. A trial can differ from run to run: one earlier trial of `missing-permission`
did not ask the EM, and the role text then made the ask explicit.
