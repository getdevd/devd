# Contributing

## Set up

Bun 1.4.4 exactly (`.bun-version`).

```sh
bun install --frozen-lockfile
bun run lint
bun run test:gate
```

Run `scripts/install-dev-tools.sh` once for `shellcheck` and `gitleaks`.
The gate needs `tmux`, `strace`, `bubblewrap` and `socat`. On Ubuntu:
`sudo apt-get install tmux strace bubblewrap socat`.

## Rules

- Keep a change small and say why in the commit message.
- Add a test that fails without your change.
- Do not add a network call without a row in `docs/network.json` and
  `docs/network.md`.

## Sign off your commits (DCO)

Every commit needs a `Signed-off-by` line. It says you wrote the change or
may submit it under the MIT licence, as in the
[Developer Certificate of Origin](https://developercertificate.org/).

```sh
git commit -s -m "Say what the change does"
```

The DCO check on each pull request fails when a commit has no
`Signed-off-by` line.

## Pull requests

Fill in the template. Run `bun run test:gate` locally. CI runs lint (without the
private owner-scan rule) and the same tests in parts: the unit tests in one
job, and the integration files in eight parts (`--shard=K/8`).

## Maintainer and merge policy

- The main branch takes pull requests only.
- A merge needs passing CI and a Signed-off-by line on each commit.
- Pull requests are open to collaborators only.
- Force push and branch deletion are blocked.
- Only the release job creates release tags.
- Only the maintainer marks a release stable.
- Workers are on no bypass list.
- Publishing credentials belong to the trusted release job.

The workflows in `.github/workflows` have no privileged pull-request
trigger, no secret, no write token and no self-hosted runner.

## How to contribute

If you are not a collaborator, open an issue, because a pull request from you is not accepted.
