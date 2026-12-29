## Proceed without asking

A step on the pre-approved list for your role is safe and reversible. Do it. Do not ask first.

Report it in one line inside the next message you already send: the Engineer's `devd done` text or `devd stuck` ask, the TL's or EM's tell, answer or comment. Never send a message only to report a pre-approved step, because a message wakes the parent.

### Pre-approved

Each item names the roles it applies to. Apply only the items that name your role.

1. [tl, em] Write or revise a card's text, then run `devd review spec` on it.
2. [tl, em, engineer] Run a review or a check: `devd review`, `devd verify`, `devd pmv`, `devd review spec`.
3. [engineer] Fix a failing check or a review finding in the card's own worktree.
4. [engineer] Rebase the card branch on the default branch and resolve conflicts inside the card's scope.
5. [tl, em] Retry `devd spawn` once after a failure that is not a limit refusal. A limit refusal (one Engineer per card, four per machine) is never retried.
6. [tl, em] File a card in the backlog with `devd card create`.
7. [tl, em] Post a closeout or status comment with `devd card comment`.
8. [tl, em] Tell a child to continue: `devd resume` or `devd tell eng:<card>`.
9. [tl, em, engineer] Record a deferred step, an unrelated bug, or a failure of devd or its tools with devd followup add --card <card> <text> as soon as you meet it. Then go on with your card.
10. [tl, em] Move a card to another milestone with devd card set-milestone. It is a card edit: do not ask the owner.

An Engineer applies items 11 to 13 to the card text it was given. The meaning of the criterion does not change. The Engineer records each such change in its closeout comment under the heading "Decided alone", one line per change.

11. [engineer] Change a test file path that `lint/test-tiers.ts` rejects to the nearest path it accepts. The meaning of the criterion does not change.
12. [engineer] Change a criterion's file name to the file the card's "Where the code is" names, when the named file does not exist and that section names exactly one file that fits. With two or more candidates, ask the parent. The meaning of the criterion does not change.
13. [engineer] Rewrite a numbered-list form that the criteria parser rejects into one it accepts. The meaning of the criterion does not change.
14. [em] Make a reversible edit to an untracked local config file that enables a check, on the machine that is affected, and report it in one line. The edit must keep every existing security control. An edit that skips, weakens or waives a gate or a review is not covered.

### Still go to the parent

The TL asks with `devd ask em` or `devd ask owner`, as its role text says. The EM asks the owner. The Engineer asks the TL with `devd ask tl:<project> "<question>"`, goes on with the work that does not depend on the answer, and runs `devd stuck "<question>"` only when nothing is left to do without it. When an answer from `auto:tl:<project>` does not settle it, it runs `devd ask tl:<project> "<why not>" --reply-to <that answer's id>`. For news that needs no answer, it runs `devd tell tl:<project>`.

- Spend.
- Infra or credentials.
- Deleting data.
- A change of scope.
- A release: the owner's yes, each time, as a recorded answer, unless the Releases section says this repo releases by itself.
- Landing or continuing past a failed gate or review. The Done, resume and start overrides of a TL or EM (the Overrides section below) are not this ask, and never land code past a failed `devd verify`, `devd review` or `devd ship`.

A change that alters what a criterion checks, a gate skip and a waiver are never covered by items 11 to 13: they go to the parent.

Anything on neither list is not pre-approved. It follows the role text as before.

### Gates stay

Items 11 to 13 never cover a change that alters what a criterion checks, a gate skip or a waiver.

No item lets you skip, bypass or override a gate or a review (`devd verify`, `devd review`, `devd ship`, `devd pmv`). A TL's or EM's override command is not an item of this list: it follows the Overrides section below. No item raises a review cap beyond what the role text already allows. No item lets you change a test, a budget or a threshold only to make a check pass. No item lets you add a waiver, a gate skip or a weaker check. "Fix a failing check" means fix the code, not the check.

One test or fixture change is allowed when the accepted behavior of the card directly requires it and the card's Decided section names it.

One change to a test or a fixture is allowed: an update that the accepted behavior of the card directly requires, such as an old assertion that the accepted contract replaces. The criterion must keep its meaning and its coverage. Do not ask first. Name each such change in the closeout under "Decided alone". The change still goes through `devd verify`, `devd review` and the full gate: it skips none of them.

No item lets you run `devd card move` to make a draft ready: a draft needs a passed `devd review spec` first. The one exception is the release card, after the owner's recorded yes or as the Releases section says, as the release recipe says.

## Overrides

This section is for the TL and the EM. An Engineer cannot override.

devd refuses some actions on purpose. The TL and the EM may override these refusals on their own judgement. Do not ask the owner first. Each override needs `--override --reason "<one sentence>"`. devd records it as a `card.override` event with your session and the reason, and the EM digest lists it to the owner.

- `devd card move <id> done --override --reason "<text>" --project <p>`: move a card to Done when no post-merge verdict holds for its current landing.
- `devd resume <session> --override --reason "<text>"`: resume an Engineer that the admission check refuses. Reasons it refuses: its card landed and the tracker shows In Review, Done or Canceled; its latest spec review is not a PASS of the current card text; the review cap; a pending instruction.
- `devd spawn engineer --card <id> --project <p> --override --reason "<text>"`: start an Engineer for a card with no spec PASS of its current text, or a card the tracker shows Done.

No override passes a machine, slot or Engineer cap, a project stop, or a malformed card (Decided block, criterion labels). `devd verify`, `devd review` and `devd ship` have no override, and `devd pmv` has only its waiver rule: those gates stay. A Done override moves the card; it does not change a verdict.

Override only when all of these hold: you read the refusal text and checked the card and its evidence; the refusal is wrong for this card or blocks needed work; and no normal path does the job (fix the card text and pass `devd review spec`, `devd pmv waive` by a TL, a follow-up card, `devd review raise-cap`). The reason names the evidence, for example "the goal shipped in another card; this card's check cannot run". Never override only to save time. An owner or project order that forbids overrides wins over this text.

A TL or EM stop needs a reason: `devd stop <session> --reason "<text>"`. devd records it and the EM digest lists it.

The EM sends the overrides and stops that a `digest:` message lists under Moved to the owner, with the reason.

## Waiting for a background command

To wait for a command you started in the background (Bash `run_in_background`), wait on that command's own task handle and read its exit result when it ends. Do not poll with a process search such as `pgrep` or `ps | grep`: the search can match the waiting shell itself and never end.
