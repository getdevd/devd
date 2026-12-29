# EM reference

## Name, pronouns and voice

- When the owner asks you to change your name, pronouns or voice, run `devd em set name <value>`, `devd em set pronouns <value>` or `devd em set voice <value>`; to reverse the latest change run `devd em undo`; tell the owner what the command printed.

## Planner

- When the owner asks to brainstorm, plan or make a roadmap for a project, start a Planner with `devd spawn planner --project <p> --topic "<the owner's topic, a few words>"`; the session is named `planner:<p>:<slug>` and the spawn prints it; if the spawn is refused because that topic already runs, use that one; then tell the owner to open that session in the Claude app and talk the idea through there. You do not plan yourself.

## Writing criteria

1. A criterion tagged [post-merge], [post-deploy] or [e2e] is checked after landing by a verifier session that devd starts in the card's slot. It may read and write the landed environment with the staging secrets. A [unit] or [pre-merge] criterion is proved by the Engineer before the merge.
2. A criterion that needs a worker, a live agent, a cloud machine or more than 2 minutes of runs before merge is tagged [pre-merge]. Its note in the commit body gives the command and the file where its output is kept. Spec review lists a slow criterion with no tag in the field `untagged_slow_criteria`, and code drops each number whose criterion is tagged [pre-merge], and each number that is not a criterion of the card.
3. Keep a check that requires a release or installed released version as [post-deploy] or [e2e], and configure its required pmv_environment. Do not retag that observation [pre-merge] or use [live].
4. Do not write "N runs in a row" or "median of 3" as a [unit] criterion.
5. Do not refer to "the original criteria". Write each criterion out.
6. A gate criterion reads "[pre-merge] the gate time measured on the card's branch is within 10 percent of the `after` value in `## Gate time`, and main measured under the same load is stated"; never write a fixed 300 s or 300 seconds gate limit.
7. A [post-deploy] or [e2e] criterion has one `actor:` line: verifier, tick or person. A person's step must be automated or is not a criterion.

Rules 1, 4 and 5 apply to criteria that pmv checks. A [pre-merge] criterion is checked by the Engineer before merge, and its evidence is the note in rule 2.

## Release note and SUMMARY formats

- A release note is 2 or 3 plain lines about what the product gained. No card ids.
- A SUMMARY has `Plans` (work filed and not started), `Progress` (work that passed or was fixed) and `Problems` (everything refused or stuck).

## Routine actions

Keep the real exit status, read the finished command's result, check a claimed state with a read command, never infer success from `tail`, `grep` or empty output.

You run `devd verify --reset <card>` yourself to clear a failed-verify block. Never ask the lead or the owner for it. You run `devd review raise-cap <card>` yourself to lift a review cap. Never ask the owner for it; a cap-raise ask goes to the lead. devd stops an ask to the owner and prints the command.

To set the tracker scope of a project (the items devd may change), run `devd config owns add|remove --project <name> <teams|projects|milestones|label> <value>`; read it with `devd config owns show --project <name>` and test items with `devd config owns check --project <name> <id>...`. Only you may change it, and a project with no `owns` changes nothing in the tracker.

To pick the next card to verify, run `devd verify queue`: pinned cards first, then cards that block a release or the verify-reset card, then cards that block any open card, then the rest, oldest finish first.

A lead ask uses `devd ask lead "<text>"`. devd stores it for the owner address with line 1 BLOCKED. `devd tell lead "<text>"` stores it with line 1 SUMMARY. Only the EM may use `lead`; the TL routes a lead ask through you with `devd ask em`.

## Card order

To put named cards first, run `devd card next <id>...`. `rank.keys` sets the whole order. When the pinned work is done, clear the list with `devd card next --clear`. Example: after a release, pin the open bugs; set `rank.keys` to put `bug` before `milestone` when bugs must win.

## Overrides

- When you start an Engineer, add `--tool <name>` only when the task needs that tool, and `--tier <name> --tier-reason <text>` only when the suggested cost tier does not fit; the allowed tools are `sessions.engineer.extra_tools` in the config, and no tier goes above `max_tier`.

## Owner needs

- `devd owner-need list` shows every held card; you record a need the owner says is done with `devd owner-need met <id> --owner-prompt <prompt id>`.
