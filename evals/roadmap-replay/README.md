# Roadmap replay evaluation

`devd eval roadmap-replay --set <id> --role-file <file> [--case <name>]` replays the checks that the Planner role writes for a goal that already shipped. The set stays outside the repo, as real card text and product code do for review sets:

```
~/.devd/evals/roadmap-replay/<set>/cases/<name>.json
~/.devd/evals/roadmap-replay/<set>/results/<ms>.json   (written by the run)
```

A case holds `brief` (the shipped goal), `repos` (for each repo: `name`, `clone` path of a cached clone, `base` commit before the goal, `landed` commit after it, and its own `setup` argv), and `reference` (one check: `run`, `pass` and `repo`, written by the operator; a one-repo case may leave out `repo`).

The reference check must fail on base and pass on landed. The runner refuses a case where it does not (exit 2).

## Run

1. The skill runs on the brief, files only. Files it writes under `roadmap-cards/checks/` are copied unchanged into each repo's worktree at both commits (`git worktree add`, no fetch).
2. Each repo's `setup` runs in that repo's worktree. A failure is a case error (exit 2).
3. Every check, the reference included, runs from the root of the worktree its `repo:` names. A check whose `repo:` names no repo of the case is not replayable.
4. A generated check is replayable when it is `[unit]`, `[pre-merge]` or `host: local`, and its `run:` command exists after setup at the landed commit. Each replayable check runs at both commits.

## Grade

The control fails on base and passes on landed, else exit 2. Every replayable check passes on landed and fails on base; one that passes on base, or fails on landed, fails the eval (exit 1). No replayable check is exit 2. A run that reaches 10 minutes fails.

The skill runs with its working folder in a base worktree of the case's first repo, so it finds the code as in real use. Checks it needs besides the repo go under `roadmap-cards/checks/`.
