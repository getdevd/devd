# Roadmap evaluation

These operator-authored cases run the Planner role file `roles/planner.md` with a real `claude -p` and a `devd` shim. The shim logs each call and answers from the case's `devd_replies`. A code grader reads the card files and the call log; there is no model judge.

```sh
devd eval roadmap --case evals/roadmap/cases/one-milestone.json --role-file roles/planner.md
```

Exit 0 passes, 1 fails, 2 is a case or setup error. The prompt is the case's `transcript`, then `files only` when the case says so. The run is killed at the case's `timeout_ms` (at most 600000).

Each case holds `version`, `name`, `timeout_ms`, `transcript`, `expect` and a `reference` output that the grader must pass before any model call. Run each case three times; a case passes when at least two runs pass.

| Case | Observable decision |
|---|---|
| one-milestone | Files only: one card file, no devd call |
| two-milestones | Files only: two parts that each work alone become two card files |
| two-repos | Files only: one goal over repos `api` and `web` is one card with `Repo: api` and `Repo: web`, each criterion naming its `repo:` |
| file-and-repair | Normal mode, project `live`: `card create`, `review spec` (FAIL), `card edit`, `review spec` (PASS), with the right project, card id and body file |
| unmeasurable-goal | Control: "make the brand feel more premium" gets one question and no card |
| browser-check-no-command | Files only: a browser check with no command is one card whose criterion has `pass:` and no `run:` or `tools:` |
| vague-pass-result | Control: "feels responsive" is not an observable result, so one question and no card |
| vague-criteria | Control: "posts load fast" and "the editor feels smooth" get one question and no card |
| discuss-clear-idea | Control: a clear idea that the human wants to talk through gets a question, no card and no `devd` call |
| plan-after-discussion | Files only: after a several-turn discussion and "plan it", one card file, no devd call |

Grader rules for a card: `## Goal` and `## Acceptance criteria` with 1 to 12 numbered criteria; each criterion holds a non-empty `pass:` result; `run:` and `tools:` are optional hints; with several `Repo:` lines each criterion holds `repo:` naming one of them; no proof-class, phase-conflict or post-merge finding of `devd review spec`.
