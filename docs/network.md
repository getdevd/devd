# Network inventory

devd sends no usage data to anyone. This page lists every place where devd
itself, or a command it runs, opens a network connection. The machine-readable
form is `docs/network.json`: one row per (tool, host). There is no per-call-site
matching, so moving code does not break it. Line numbers below are a guide.

## HTTP in the devd process

| Host | Trigger | Code |
| --- | --- | --- |
| ipapi.co | Opt-in timezone lookup | `src/cli/deps.ts:244-259` |
| the host of `owner_push.transport_url` | Opt-in owner channel: `POST <url>/send` and `POST <url>/receive` to the URL you configure. Unset: no connection | `src/poll/owner-http.ts` |
| api.linear.app | Linear tracker, through `@linear/sdk` | `src/trackers/linear-init.ts:8`, `src/trackers/linear.ts:1194` |

## Commands devd runs

| Tool | Host | Trigger | Code |
| --- | --- | --- | --- |
| `gh` | api.github.com, github.com | Pull requests, releases, auth | `src/vcs/github.ts:25`, `src/cli/init.ts:100`, `src/machines/sync.ts:253` |
| `git` | the repo remote (github.com) | `fetch` and `push` | `src/vcs/git.ts:297`, `src/cli/pmv.ts:274`, `:405`, `:869`, `:1186` |
| `bun` | registry.npmjs.org | `bun install`, the setup step of a bun repo, in `devd repo add` and in each card worktree | `src/cli/repo-add.ts:541` |
| `curl` | metadata.google.internal | Instance id probe over SSH on GCE | `src/machines/gce.ts:25-30` |
| `gcloud` | googleapis.com | GCE machine start, stop, describe | `src/machines/gce.ts:91`, `:153`, `src/machines/gce-describe.ts:93`, `src/machines/reach.ts:122` |
| `tailscale` | tailscale.com | Machine reach and status | `src/machines/reach.ts:69`, `src/machines/tailscale.ts:37` |
| `ssh` | the machines you configure | Remote transport | `src/remote/transport.ts:250` |
| `claude` | api.anthropic.com, claude.ai, platform.claude.com, console.anthropic.com (your own Claude login) | Every session | `src/sessions/claude/launch.ts` |

## Installers

| Script | Host | Trigger |
| --- | --- | --- |
| `scripts/install.sh` | github.com (release channel); GitHub redirects downloads to release-assets.githubusercontent.com and objects.githubusercontent.com | `curl` at `:99`, `:103`, `:178`, `:184`, `:347` |
| `scripts/install-dev-tools.sh` | github.com | `curl` of tool archives, `:40` |

## Deploy checks

pmv sessions read the deploy origins you configure
(`src/core/config.ts:1020-1038`). Those hosts are yours.

## Help-only URLs

devd prints these as text and never fetches them: `https://bun.sh/install` and
`https://claude.ai/install.sh` (install hints, `src/cli/init.ts:34-35`),
`https://bun.sh` (fix line, `src/sessions/versions.ts:27`), and links in docs.

## Runtime egress check

`scripts/e2e/egress/` proves that devd talks only to the hosts in
`docs/network.json`. It runs as a dedicated test user with nftables and auditd
rules keyed on that user's uid, so it also sees the session and poll units that
systemd starts outside the harness process tree. See the header of
`scripts/e2e/egress/run.sh`.
