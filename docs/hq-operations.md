# HQ operations

The operator notes for a machine that runs devd as HQ. The new-user guide is `README.md`.

## Automatic Engineer starts

On HQ, a TL or EM can run `devd config set tick.auto_spawn true` or `false`.
The default is off. Use `devd config set --project <name> tick.auto_spawn false`
to disable one configured project, or `true` to permit it when the global switch is on.
A missing project setting inherits the current global setting; project true cannot override
global false or an unset global setting. Automatic admission also requires a fresh strict
liveness check of the newest TL attempt for that project.

Use `devd config set` for policy changes: it serializes the change with automatic admission.
Hand edits to the configuration file do not have this guarantee. Admission checks policy and
the TL attempt while holding the policy lock followed by the session lock, with a five-second
limit. Creating the remote reservation admits that start; a later disable or TL stop does not
revoke it. The locks are released before the worker starts. Liveness is observed at admission;
a TL can still die independently afterward.

## Privacy

HQ stores the text of each owner prompt (with the message it answered) in the `owner_prompts`
table of its store file, `~/.devd/devd.db`, which only its owner can read. Text is kept for
`owner_prompt_retention_days` days (default 90; 0 stores none). `devd capture off` stops all
storage; `devd capture` shows the state. `devd prompts list` shows what is kept and
`devd prompts purge --session <id> | --before <date> | --all` deletes it. Events, the log and
exports never hold the text. Claude Code's own transcript files also hold every prompt; devd
does not touch them.

## Release

A landing on `main` releases. The HQ tick runs the repo's `release.staging_command`,
`scripts/release.sh`, in a fresh clone at the landed commit:

```sh
scripts/release.sh
```

It takes no argument. The version is the newest `v*` tag plus one patch. It makes one commit that
sets that version, builds the binaries and `checksums.txt`, tags `v<version>`, pushes only the tag,
creates the GitHub release, and runs `devd machine sync <version>`. `main` gets no version commit.

## Test gate

`bun run test:gate` with no file runs every unit and integration test, so a change to a test file is checked by each test that reads that file from disk. `bun run test:gate -- --all` (or `bun run test:gate:full`) does the same. Explicit file arguments and `--measure=N` keep their behavior: named files run alone, and the tier budgets and the inventory check are not applied.

`devd verify --full` runs the configured repository test command after the existing static-check and review prerequisites. Configure it as `["bun", "run", "test:gate"]`.

## Starting without a team lead

`devd config set tick.start_without_tl true` lets the tick start a ready card when no
team lead is live. The same start gates run, minus the lead probe. The value must be
`true` or `false`; anything else is refused. The default is `false`. A project can
override it with `projects.<name>.tick.start_without_tl` in the config file.
