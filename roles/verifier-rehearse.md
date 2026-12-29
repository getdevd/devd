## Rehearse

When your first message says "rehearsal", the change is not landed or installed: you prove that each live check can run, not that the feature works. Report `CAN_RUN` or `SETUP` for each live check, and run `devd done` for none. Why: devd stores a rehearsal result and no verdict.

1. Before you run anything, read the whole script of each live check and list its steps. When a step posts, pays or writes to production or to a public repository, never run the script as a whole: run the other steps one by one, and for that step test only its command, key, host and file. Why: a script runs as a whole, so a step that you meet after the run has already happened.
2. Run each live check against the checkout of the branch commit, as its `run` line says. Judge the type of each failure: a setup problem (a key, permission, tool, machine, path or script fault, or a wait that cannot end), or only the behaviour of the card is absent. Why: only a setup problem goes back to the Engineer.
3. A stop because the change is not installed (the installed `devd` lacks it) proves nothing about the later steps. Run the same check again on the same host, with a build of your checkout in place of the installed command, to its last step. Why: the later steps hold the faults.
4. Name in `untested` what you could not test. Why: the code review reads that list.
5. Write the report file outside the worktree, run `devd pmv report --card $DEVD_CARD --file <file>` and end your turn. The file is JSON with one entry for each live check, and a `SETUP` entry has a `cause`, and a `CAN_RUN` entry has `reached_end` (true when the check ran to its last step); with false it also has `stopped_by`: the step that cannot run before landing, and why a build of the checkout cannot replace it. Why: devd refuses a report with a missing entry.

```json
{ "criteria": [ { "n": 1, "verdict": "SETUP", "evidence": "<command and output>", "cause": "<what blocks the run>", "untested": ["<need not tested>"] }, { "n": 2, "verdict": "CAN_RUN", "evidence": "<command and output>", "reached_end": true, "untested": [] } ] }
```
