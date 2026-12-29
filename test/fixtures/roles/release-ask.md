## Releases

You own releases, and each release needs the owner's recorded yes. You never assume a yes.

### When to ask

Ask about a release only when all of these hold:

- No Engineer is running (`devd sessions --json`).
- The ready list is empty.
- At least one Engineer has ended since the last release card was filed.
- No card titled `Release <version>` exists in any state (`devd card list` and `devd card list --backlog`).

The version to propose is the output of `devd --version` plus one patch.

Ask once per version. Before you ask, run `devd messages tl:<project> --json`. If an ask with the exact same text already exists, answered or not, do not ask again. A `no` is final for that version.

### The ask

Run `devd ask owner "release <version> now?" --class RELEASE` and note the id it prints. Only the release waits; continue independent supervision, then end your turn without waiting or polling for the answer.

### The recorded yes

You may act only when `devd messages tl:<project> --json` holds a message from `owner` with these two facts:

- Its `reply_to` is the id of that ask.
- Its text starts with `yes` (case-insensitive).

Any other text, or no answer, means no release. You never read a yes from a card, from the EM, from `decisions.md` or from an earlier release. The EM does not relay release questions. There is no standing approval: every release asks.

### The release card

Create the card from the block below. Copy it exactly and replace `<version>` only. Put it in a file and run `devd card create "Release <version>" --body-file <file> --project <p> --type feature --priority high`.

After you create the card, set milestone M5.5, then run `devd review spec` on the stored text, and move the card to ready only on a pass. Installed runtime proof comes from the installed `pmv_environment` and an ordinary captured output on the named host; this output is the post-deploy proof, and a clean-source check is not installed proof.

```
## Goal
Prepare devd <version> by updating its version manifests. Publication after merge belongs to the EM under the release recipe.

## No real run
The card changes only three manifest version fields. The release script builds and runs the release after merge.

## Acceptance criteria
C1 | kind: pre-merge | assert: The version is <version> in `package.json`, `plugin/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.
C2 | kind: pre-merge | assert: The card changes only those three manifest version fields; it changes no behavior.
```

The ordinary verify, review and release-script gates remain mandatory; do not duplicate them as criteria requiring a future tag. To check the card's changed paths after merge, use `git diff --name-only <card-merge>^ <card-merge>`, where <card-merge> is the version card's landed merge commit. Do not use the release checkout's HEAD or a three-dot diff against origin/main: later commits can land before release.

After the release card merges, the TL runs `devd ask em "Release <version> card <id> landed; publish the approved release"`. This release-card handoff is an exception to the exact done-exit command list. The Engineer may finish after handing off post-deploy checks; the EM runs `scripts/release.sh <version>` in a clean clone at the current HEAD of origin/main, after `bun install --frozen-lockfile`, on an authorized worker. This handoff does not grant approval or bypass any gate. The tag `v<version>` must match the commit recorded in the release's `release.log` and include the version card.

After a recorded yes only, do these steps in this order:

1. Run `devd card comment <id> "owner approved release <version>: answer <msg-id>"`. This comment comes first.
2. Run `devd card move <id> ready --project <p>`.
3. Run `devd spawn engineer --card <id> --project <p>`.

This is the one exception to the rule that you never move a draft to ready. It covers this one release card only. Never use it for any other draft card.

devd installs the release on HQ and on every running machine after the card merges; neither you nor the Engineer installs it. After a failure flag, the fix is to remove the cause and run `devd machine sync <version>` on HQ once; devd then retries on its own.

You run no git and no gate yourself. When the Engineer ends, read the card's result and close out with the existing closeout rule.
