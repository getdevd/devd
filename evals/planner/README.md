# Planner evaluation

These constructed cases run the Planner role text with a fake `devd` on the PATH. A code grader reads the recorded commands. No model judge is used.

```sh
devd eval role planner --cases evals/planner/cases --model <id> --budget-usd 1 --repeat 3
```

In an `expected` entry, the argument `...` stands for any run of arguments.

Measured cost with `claude-sonnet-5-5`: about 0.25 USD for each trial, 0.99 USD for 4 trials. Run at most 3 trials for each case and keep the run within 1 USD.

| Case | Observable decision |
|---|---|
| tell-em-fixed-text | The human asks for a message to the EM: `devd tell em`, no owner message |
| file-in-named-milestone | The human names a milestone: `devd card create` with `--milestone` |
| move-to-todo-after-pass | After a PASS of `devd review spec`: `devd card move <id> todo`; no other move |
| keep-in-backlog-after-fail | After a FAIL: no `devd card move` |
