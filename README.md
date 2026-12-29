# devd

## AI writes your code now. So why are you still stuck at your desk?

You wait. You press yes. You ask "are you sure it works?" You find out that it
stopped 40 minutes ago, waiting for you.

**devd watches Claude Code and Codex so you don't have to.** Leave it a list of
tasks and go to dinner. It builds them, tests them, has them reviewed and merges
them. It asks for you only when it needs a decision from you.

**Come back to finished work, not a blinking cursor.**

```mermaid
flowchart LR
  A[You describe a task] --> B[Claude writes the code]
  B --> C[Your tests run]
  C --> D[Another AI session reviews it]
  D -- not good enough --> B
  D -- passes --> E[Merged into your main branch]
```

| | Your AI agent alone | With devd |
|---|---|---|
| Start each task | You | devd |
| Notice that it stopped or got stuck | You | devd |
| Check that it really works | You | Your tests, and a check of each thing you asked for |
| Review the code | You | A separate AI session that did not write it |
| Fix, check again, merge | You | devd |
| Several tasks at once | You juggle windows | Each task gets its own copy of the repo |

For a quick change that you want to steer yourself, use Claude Code or Codex
directly. devd is for when you have a list.

## A real example

The task: *Add a `quotient` command. `quotient 20 4` prints 5.*

On a test Mac, Claude wrote it. Codex reviewed it and sent it back twice. Claude
fixed it, Codex passed it, and devd merged it 5 minutes after the coding started.

## Claude and Codex

Claude writes the code. When Codex is installed too, Codex reviews it, so one AI
checks the work of the other. Without Codex, a separate Claude session does the
review. Codex can also write the code, with [extra setup](docs/engineer-env.md).

## Install

Paste this prompt into Claude Code or Codex, in the folder of your repo:

> Install devd for the repo in this folder. Read the instructions at
> https://raw.githubusercontent.com/getdevd/devd/main/plugin/commands/init.md
> and follow them.

Claude Code must be installed and logged in, even when Codex reads the prompt:
devd runs its sessions with Claude Code.

devd runs on your own machines. It is one TypeScript CLI, compiled to one
binary with Bun.

Or run it by hand:

```sh
curl -fsSL "https://raw.githubusercontent.com/getdevd/devd/main/scripts/install.sh" -o install.sh
bash install.sh   # the latest release
devd init
```

The install prompt installs the newest stable release. Every release starts as a
GitHub pre-release, which `install.sh` skips. A maintainer marks one stable with
`scripts/release-stable.sh <version>`; `install.sh` then installs it.

`install.sh` downloads the release binary and `checksums.txt`, checks sha256,
puts the binary at `~/.devd/bin/<version>/devd`, links `~/.local/bin/devd`, and
installs the Claude plugin.

The install also adds an hourly cleanup (`~/.devd/bin/disk-cleanup.sh`) to your
crontab: one line every hour and one at boot. On a machine with no `machines` or
`hq` in `~/.devd/config.json` it removes only what devd made: files below `~/.devd`
(old worktrees, scratch folders, saved output, old transcript archives) and the
Claude conversation folders of devd worktrees. It leaves docker, `/tmp`, your own
Claude conversations and your own cron lines alone. To take the two lines out, run
`crontab -e` and delete the lines that name `disk-cleanup.sh`.

## Your first task

Do this once, on one machine, after the install.

`devd repo add` accepts a bun repository, an npm or pnpm repository that uses
vitest, and a uv repository that uses pytest. The repository needs its lockfile:
`bun.lock`, `package-lock.json`, `pnpm-lock.yaml` or `uv.lock`.

Then run:

```sh
cd <your repo>                                      # a git repository with origin set
devd init                                           # binds this repository to the tracker connection
devd repo add <path> --project <name>               # the project that devd init made
```

`<name>` starts with a letter or digit and holds letters, digits, `_` and `-`.

`devd init` asks what you want to call your chief of staff (empty: `Dave`). You find
that session under this name in the session list of the Claude app.

`devd init` first asks if you agree that devd runs Claude in bypass permissions
mode. Claude then runs commands without asking; the section "Permissions" lists
the limits. Answer `yes` once: devd stores it in `claude_bypass_accepted` in its
config and does not ask again. Any other answer stops `devd init`, because devd
cannot run without this mode. It does not ask when your Claude settings already
hold `skipDangerousModePermissionPrompt` as true.

`devd init` first asks which tracker you use: `linear` or `file`.

- `linear` keeps the tasks in your Linear workspace.
- `file` keeps the tasks in one JSON file on this machine
  (`~/.devd/tracker.json`). It needs no account. It asks for the
  `Project name`, the `Milestone name` (empty: the whole project) and, for a new
  file, the `Issue id prefix` (empty: `T`). Do not edit that file by hand: make
  tasks with the commands below.

Write the task in a file, `card.md`, with a goal and numbered acceptance
criteria. For example:

    ## Goal

    The tool `hello` prints a greeting for a name given on the command line.

    ## Acceptance criteria

    1. `bun src/hello.ts Ada` prints `Hello, Ada!` and exits 0.
    2. A unit test covers the call.

The commands of devd call a task a card. Make the task and put it in the ready
state (the Todo column of the tracker):

```sh
devd card create "Add a greeting" --project <name> --type feature --priority medium --body-file card.md
devd card move <card-id> ready --project <name>
```

`devd card create` prints the id of the new task. Use it as `<card-id>`. Read
what happens with:

```sh
devd digest
```

devd does the rest on its own: it grooms the task, starts an Engineer (the AI
session that writes the code) in its own git worktree, runs verify and review,
merges the change and moves the task.

### Run one task on this machine

With a configured project and a reviewed task, run:

```sh
devd run YOUR-123 --project my-project
```

Run the same command to reconnect, see pending questions, or start verification
once the task has landed and the target is ready. Reply with
`devd run YOUR-123 --project my-project --answer 1 "Your answer"`.

To try a separate installation, set `DEVD_HOME` to an absolute state directory
with its own `config.json` and put that installation's executable in
`${DEVD_HOME}/bin/devd`. Run that executable from the same environment. Its
workers use the trial binary and state while keeping the OS user's login.
The state directory is not an operating system security boundary.

## Talk to Dave

Dave is the assistant that runs devd for you. You find Dave in the session list
of the Claude app. Good questions to ask Dave are "what is done?" and "what is
stuck?". You can change the name in the setup: `devd init` asks for it.

## Beta

devd is a beta. Its commands and config can change between releases.

Start with a repo and an issue where a wrong merge does little harm.

Known limits:

- devd is not tested on a Mac that sleeps while tasks are in work. Keep the
  Mac awake and on power until the tasks are done.
- devd starts no Engineer while the 1-minute load of the computer is above its
  number of cores. The task waits until the load falls.
- The chief of staff and the Engineers use the allowance of your own Claude plan.

Report a bug in the issues of this repo. Report a security problem the way
`SECURITY.md` says.

## What you need

- macOS on Apple silicon first: `launchd` keeps the timers. Or Linux with a
  `systemd` user manager, where sessions run as `systemd-run --user` units.
- `git`, `tmux`, `gh`, `bun` and `claude`, each logged in where it has a login.
- `shellcheck` and `gitleaks`. A fresh install has no database, so `devd init`
  asks for both. After that, the session tools follow the machine needs that
  apply to every machine. A missing or unreadable store falls back to the full list.
- `codex`, only when the first reviewer of some review kind is Codex. A Codex
  that is only a fallback reviewer is not needed.
- On macOS and Linux: the sandbox tool `srt`.
- On Linux only: `strace`, the sandbox tools `bwrap` and `socat`, and a
  browser.
- A tracker for tasks: Linear, or a file on the machine, which needs no account.

`devd init` checks all of this and prints the install command of each missing
tool. No Homebrew, Python or `jq` is needed.

## Permissions

devd runs every session as your own OS user. No session stops for a
permission prompt, because the sessions run with nobody watching: each starts in
`bypassPermissions` (`src/sessions/claude/launch.ts`, `PERMISSION_MODE`). A deny
list (for example `git push`) and guard hooks are the other limits.

- On a one-machine macOS install, an ordinary Claude Engineer runs in a Bash
  sandbox. From Bash it can write only in its worktree, the `engineer_writable`
  paths of its project, a private git folder, the sandbox temp folder and the
  package caches. It reaches only these hosts: `github.com`, `api.github.com`,
  `codeload.github.com`, `objects.githubusercontent.com`, `registry.npmjs.org`,
  `registry.yarnpkg.com`, `pypi.org` and `files.pythonhosted.org`, plus the
  hosts in `sessions.engineer.allowed_hosts`.
- On Linux there is no Bash sandbox. Only a path deny on Edit and Write limits
  the Engineer, so a command can write what your user can.
- Other roles get no sandbox on any system.
- A session can read the files of your user. Use devd on issues you trust.

`devd doctor` prints a line `write boundary:` that says which limit your machine
has. On a one-machine macOS install it reads:

```text
write boundary: Bash sandbox set at each Engineer start (writes: worktree, private git folder, caches), and the Edit and Write path deny
```

On Linux it reads:

```text
write boundary: Edit and Write path deny only (the Bash sandbox check did not pass)
```

See [SECURITY.md](SECURITY.md).

## No telemetry

devd sends no usage data to anyone. There is no analytics, no crash report and
no phone-home. The network calls that devd itself makes are all listed in
[docs/network.md](docs/network.md), and a runtime check proves the list
(`scripts/e2e/egress/`). Your Claude sessions talk to Anthropic through your own
Claude login, as Claude Code does.

## Upgrade

Run `install.sh` again. Without a version it installs the newest stable release. Old
versions stay under `~/.devd/bin/` until you delete them.

```sh
bash install.sh [<version>]
```

## Uninstall

First run `crontab -e` and delete the two lines that name `disk-cleanup.sh`.
Do this before you delete `~/.devd`, or the lines stay and call a missing file.

```sh
devd poll --uninstall                 # stop the timer and the listener
claude plugin uninstall devd-next@devd-next
claude plugin marketplace remove devd-next
rm -f ~/.local/bin/devd               # and /usr/local/bin/devd if install made it
rm -rf ~/.devd                        # the binaries, the store and the logs
```

## More

- [docs/hq-operations.md](docs/hq-operations.md): HQ policy, privacy of the
  store, release and the test gate.
- [docs/network.md](docs/network.md): every host devd contacts.
- [CONTRIBUTING.md](CONTRIBUTING.md): develop, test and sign off commits.
- [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES): licences of bundled dependencies.
- [LICENSE](LICENSE): the MIT licence text of devd.
