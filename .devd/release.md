# Release of devd

## prepare

The commit is on `main`. Check it: `git fetch origin main` then `git merge-base --is-ancestor <commit> origin/main`. `<commit>` is the commit of the run.

## run

1. `scripts/release.sh`

The script tags the next patch, builds, runs `gh release create` and `devd machine sync`. A rerun finishes what is missing and makes no second tag.

## deployed

Command: `gh release view v<version> --repo <slug>`, where `<version>` is the version the script printed and `<slug>` is the `owner/name` of `origin`.

Pass: the output shows the tag `v<version>`.

## verified

Command: `devd --version`, run after `devd machine sync` on HQ.

Pass: it prints `<version>`.

## rollback

Delete nothing. Tell the EM which step failed. HQ is pinned back by the release gate when the window after the install is worse. A failed step is not a rollback.
