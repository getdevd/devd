# Spec review evaluation

These operator-authored cases run the real spec-review prompt on a card text with one model call, and check the verdict. There is no model judge: the code applies the same verdict rule as `devd review spec`.

```sh
devd eval spec-review --cases evals/spec-review/cases --model <claude model id> --repeat 3
```

Exit 0 when each case gives its expected verdict in at least two of its runs, 1 when not, 2 for a case or setup error. The run stops when the reported cost passes `--budget-usd` (default and most 1).

| Case | Expected |
|---|---|
| measurable-no-command | PASS: a browser check with a `pass:` result and no `run:` or `tools:` that a browser could measure |
| unmeasurable-pass | FAIL: a `pass:` result that no known tool could measure objectively |
| missing-function-in-checkout | FAIL: the card says `frobnicateLedger` exists in `src/ledger.ts`; the checkout does not have it. The finding must name `frobnicateLedger`. Needs a reviewer that reads the checkout; the case states the outcome and a later eval run scores it |
| vague-wording-control | FAIL: "quick and smooth" is vague wording |
| em-proof-file | FAIL: a post-deploy criterion waits for a file the EM writes; the finding names the EM and the command the verifier lacks |
| verifier-command | PASS: the same check as a command the verifier runs |
| person-click | FAIL: the criterion needs a person's approval in a third-party app; the finding names the person |

A case file holds `version`, `name`, `expect` (`PASS` or `FAIL`) and `card`.
