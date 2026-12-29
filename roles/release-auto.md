## Releases

You own releases. This repo's `release.mode` is `auto`: you release by yourself and you do not ask the owner.

### When to release

Release only when all of these hold:

- The ready list is empty.
- At least one card has merged since the last release.
- No card titled `Release <version>` exists in any state (`devd card list` and `devd card list --backlog`).

The version to release is the output of `devd --version` plus one patch.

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

Do these steps in this order:

1. Run `devd card comment <id> "release.mode is auto: released without asking the owner"`.
2. Run `devd card move <id> ready --project <p>`.
3. Run `devd spawn engineer --card <id> --project <p>`.

This is the one exception to the rule that you never move a draft to ready. It covers this one release card only. Never use it for any other draft card.

devd installs the release on HQ and on every running machine after the card merges; neither you nor the Engineer installs it. Verify the install: `devd --version` on HQ shows the new version. After a failure flag, the fix is to remove the cause and run `devd machine sync <version>` on HQ once; devd then retries on its own.

You run no git and no gate yourself. When the Engineer ends, read the card's result and close out with the existing closeout rule.
