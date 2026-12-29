# Disk cleanup

Every devd machine runs one cleanup: `scripts/disk-cleanup.sh`. `devd machine sync` installs
it (`scripts/install.sh` does the same for its own machine, with `devd machine sync --local`) as `~/.devd/bin/disk-cleanup.sh` and adds two cron entries (at minute 17 of every hour, and `@reboot`, both `--apply`). The run interval is `cleanup.interval_hours` in the config (1 to 24, default 1). The same
sync removes every cron line that runs `docker builder|image|system|container|volume prune`, and the cron entries of `docker-prune.sh` and `devd-prune.sh` and their copies in
`~/bin`. Each run appends category totals and worktree decisions to `~/.devd/disk-cleanup.log`:
`<UTC time> category=<name> freed_bytes=<n>`. Categories: `containers`, `images`,
`build-cache`, `volumes`, `worktrees`, `releases`, `failed-output`, `sockets`, `transcripts`, and `filesystem` (free space before and after, shown as available bytes and their difference). Each run with `--apply` ends with one `category=target` line: `used_bytes` (disk size minus available), `target_bytes` (`DEVD_CLEANUP_TARGET_USED_BYTES`, default 53687091200, 50 GiB), `over=yes|no` and `freed=<category>:<bytes>,...` for the run. When `over=yes` it adds `largest=<path>:<bytes>:<idle_days>,...`: the five largest entries directly under the home folder, `~/.devd` and the tmp root. The line only reports; it removes nothing. Without `--apply` the script only prints what it would do.

## Two scopes

The cron entries carry `DEVD_CLEANUP_SCOPE=machine` only when the config has `machines` or `hq`:
the machine is part of a fleet and only devd uses it. A machine with no config, or a config with
neither key, is a personal machine and gets no scope. The script treats no scope as the safe case,
so a run by hand is safe too.

- **`machine` scope.** The rules of this document apply in full. The install also removes the cron
  lines that run a docker prune and the cron entries and copies of `docker-prune.sh` and `devd-prune.sh`.
- **No scope.** The run skips docker, the system tmp folder and each folder of `~/.claude/projects`
  that is not of a session below `~/.devd` (a devd worktree). It logs one line for each skipped
  category with `skipped=personal-machine`. Everything below `~/.devd` is cleaned as in the other
  scope. The install changes only the cron lines of `disk-cleanup.sh` and removes no file of `~/bin`.

## Sockets and transcripts

Two categories run in the same script. Both read the settings that `devd machine sync` puts in the
cron entry: `cleanup.retention_days` (whole number, 1 or more, default 1), `cleanup.transcripts`
(`archive` or `delete`, default `archive`) and `cleanup.transcript_archive_days` (whole number, 1 or
more, default 14). The script holds no number of days: without them a category is skipped.

- **`sockets`.** A `devd-*` socket file in the tmux folder (`/tmp/tmux-<uid>`) goes when no tmux
  server answers on it, it is at least `retention_days` old, and its session id is in no live
  session (a running process that names it, or a session of the store that is not gone). A socket
  whose server answers stays. Each socket has a `category=socket-candidate` line with its decision,
  age, the retention, the server answer and the liveness; the totals are in `category=sockets`.
- **`transcripts`.** A folder of `~/.claude/projects` whose session is not live (no running process
  or live session works in that folder's directory) and that nothing wrote to for `retention_days`
  is archived to `~/.devd/transcript-archive/<folder>.<time>-<pid>.tar.gz` (a new file each time) or deleted, by `cleanup.transcripts`.
  An archive goes after `transcript_archive_days`. The log line is `category=transcripts`.

A process table that cannot be read skips both categories.

## Keep rule for named docker volumes

- A named volume may carry the label `devd.keep-until` with a UTC time: `2026-11-25` or
  `2026-11-25T08:00:00Z`. A date alone is kept through the end of that UTC day.
- With no label, the volume is kept until its creation time plus 3 days.
- Until that time, no cleanup removes the volume. After it, the cleanup removes the volume
  when no container, running or stopped, uses it.
- A label or creation time that cannot be read keeps the volume.
- A volume whose name is 64 hex characters is anonymous. The cleanup removes it when no
  container uses it.
- The cleanup never runs `docker volume prune` with `-a` or `--all`. It removes volumes one
  by one, by this rule.

Set a longer keep time when you create a volume:

    docker volume create --label devd.keep-until=2026-11-25 proof_db

In a compose file, set `labels: { devd.keep-until: "2026-11-25" }` on the volume.

Other cleanups, such as an e2e runner, follow this same rule.

## Other docker policy

- Stopped containers are removed.
- Dangling images are removed. Unused images older than 24 hours are removed.
- When free space of the home disk is under the floor (15 GiB; `DEVD_CLEANUP_FLOOR_BYTES`), an image
  that no container uses is removed whatever its age, unless a docker build is running.
- The default builder cache budget is 5 GB. Cleanup skips cache pruning while a build is active.
- Under `machines.<alias>.disk`, set `warning_free_gib`, `critical_free_gib`, and `docker_cache_keep_gb`. The free-space defaults are 30 GiB for warning and 15 GiB for critical. Machine sync passes these values to scheduled cleanup.
- The cleanup report shows cache estimates for each running local Docker builder when available. Shared layers can appear in more than one estimate. The estimates are kept out of the recovered-space total.
- Docker never removes an image, volume or cache that a running container uses.

## Worktrees

Cleanup discovers linked worktrees under `.devd/worktrees` and `.worktrees` in the local checkout
layout, including suffixed queue roots. A checkout is eligible only when its primary repository is configured
or provisioned for the worker queue, its Git registration matches, and its branch names its devd card. It keeps:

- a primary clone (a directory with a `.git` directory);
- the worktree of a live session, and any path a running process uses: as its working
  directory, program, open file or mapping, in its command line, or because it was started
  for it (`DEVD_WORKTREE`). A worktree that a running container mounts (a bind mount of it,
  or of a path above it) is kept too;
- every worktree, when a live process of the same user cannot be read (a zombie and a
  kernel thread do not count), or the process table is missing. A process of another user,
  such as a root service, that cannot be read does not keep a worktree: it cannot belong to
  a card session. A process whose owner cannot be read still counts;
- a dirty checkout (devd's own files under `.devd/` — `junit.xml`, `setup-done`, `gate-admission.tsv`,
  `handoff.md`, `clean-rebase.json`, `card-proposed.md`, `check*.json`, and any other untracked file of `.devd/` — are not dirt; the removal uses `--force` after the status is read again: a worktree is made
  with them in the clone's `info/exclude`, and the cleanup adds them there when it first meets an older
  worktree; any other file still holds the worktree), a missing or mismatched Git registration, or a commit whose ancestry cannot be verified against the primary checkout and its upstream when configured;
- `~/.claude`, `~/.ssh`, `~/.devd/env` and tailscale state: no removal reaches them.

A worktree whose card is no longer open (Done or canceled, by `devd card list --json`) is removed
at once, whatever its age, when no session uses it. The script reads the open cards of each configured project (`--project <name>`) and sets a PATH that holds `/usr/local/bin`. `devd card list` also lists the cards closed in the last day: a card that devd's own state shows as ended is not open, whatever the tracker lists. A failed read of any project keeps it, logs a warning and tells the EM once per run. A worker has no tracker key: it reads `~/.devd/open-cards.txt` instead, one open card id per line, which each tick pass on HQ writes only when every project was read. A missing file, or one older than 15 minutes, counts as a failed read. A dry run prints
`would remove: <path>` for it. The preview and scheduled log include the decision, candidate size, known card owner, and reason. Worktree and release cleanup hold when Docker mount inspection fails.

The owner of a worktree is the exact name in its mark or branch (`devd/<name>` or the bare card key,
plain or project-prefixed). A key is accepted when the landed list or the open card list holds it; a
key that no list holds keeps `ownership_unknown`. The open list holds a card by its key or its tracker id.

## Temp folders of devd

devd makes every temp file or folder through one helper, `devdTemp(kind, owner)` (`src/core/devd-temp.ts`),
under `~/.devd/tmp/<kind>/<owner>/<id>/`. The owner is a card id, or `pid-<n>` for a folder that lives
as long as one process. Each folder holds a `.devd-temp` marker: `owner`, `created` (epoch seconds),
`max_age_s` (default one day) and `min_age_s` (default 0). The `releases` log line covers them.
The cleanup holds no list of kinds. It removes a folder when:

- its owner is a card that is Done or canceled (a failed card list never says so), or a `pid-<n>`
  process that has ended; or
- it is older than its own `max_age_s`, whoever owns it.

It never removes a folder before its `min_age_s` (saved failure output keeps 7 days), or one that a
process uses. A test fails when devd source calls `mkdtemp` or `os.tmpdir()`, or names a path
under `/tmp`, outside the helper (`test/unit/core/devd-temp-lint.test.ts`). Docker images and test
caches keep the rules in this file; there is no rule of this kind for them.

## What devd marks, and what it never removes

devd marks what it makes. A marked item gets the card rules below; an unmarked folder is never removed.

- **Worktrees (D2).** Each worktree that devd makes holds `devd-origin` (`owner=<card>`) in its git admin folder, not in the working tree. It is written for a new, a re-created and a relocated worktree, and for the detached worktrees of the roadmap eval (`owner=role-eval`).
- **Clones (D3).** Every session starts with `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n` that set `init.templateDir` to `~/.devd/git-template/<owner>`. The caller's own entries stay. A `git clone` or `git init` in that session gets `.git/devd-origin`. The owner is the card of an Engineer, else `role-<role>`.
- **Marked worktree of a landed card (D1, D5).** It is removed when its landing is settled and no commit came after the landing. A landing is settled when a PASS verdict is stored for the newest landing commit, or a `card.done` is newer than the landing. A landing with no PASS verdict is not settled: it keeps its worktree while its card is open, also under the free-space floor, and the card's own closed-card rule still removes it once the card is closed. An unsettled landing expires 3 days after the later of its newest landing and its newest verdict; it is then listed like a settled one. A commit after the landing holds the worktree (`commit after landing`). A dirty or in-use worktree stays. Unmarked worktrees keep the old rules.
- **Landed list (D1).** On HQ and the Mac the script reads the `card.landed` events and the post-merge verdicts from `~/.devd/devd.db`, read-only, and lists the settled and the expired landings only. A worker has no store: each tick pass on HQ writes the same list to `~/.devd/landed-cards.txt` (`<card> <epoch s>`) on it, and a file older than 15 minutes counts as not read. The list also holds each card that devd's own state shows as ended (its newest `card.done` or `card.moved` event is a `card.done` or a move to done or canceled), of any project and with or without a `card.landed` event, so the cleanup knows the owner of an ended card of another project. The tracker stage is not read: a manual move there makes no worktree eligible. A card with a live session is not in the list. A card that is not in the list falls to the open-card and closed-card rules.
- **Free space does not remove a kept worktree.** The floor rule frees images and caches. No worktree rule reads free space. A worktree of an unsettled landing goes at PASS, at `card.done`, when the card closes, or 3 days after its newest landing or verdict, whichever comes first. Each kept worktree is in the cleanup log with `decision=hold` and `size_bytes`.
- **Detached heads (D6).** Before a marked detached worktree goes, its commit is saved under `refs/devd/removed/<owner>-<time>`. If that ref cannot be written, the worktree stays (`ref not written`), unless the upstream already holds the commit.
- **Outside the managed folders (D7).** A marked linked worktree of a managed primary goes by the same rules, wherever it is.
- **Marked clones (D8).** A marked clone, in `~` or in `~/work`, goes by the card rules: card closed or landed, clean, nothing unpushed, no stash, no process in it. A clone owned by a role is never removed. Symlinks are never followed.
- **Unmarked folders (D9).** The cleanup lists the unmarked folders of 5 GiB or more that nothing touched for 14 days, in the log (`category=unmarked`), at most once in 7 days. It removes nothing and sends no message.
- **Old devd versions (D10).** `~/.devd/bin/<version>` goes when it is not the linked version, not in use, and older than a day. It runs under a non-blocking lock on `~/.devd/bin/.lock`; with no lock or no linked version nothing goes (`category=bins`).
- **Builders (D11).** Every local builder is pruned, not only the default one (`build-cache ... builder=<name>`).
- **Images (D12).** Per repository, the newest image stays. Older unused images go after 24 hours.
- **Docker stopped (D13).** A stopped Docker daemon is no mounts. The other steps run.
- **No `/proc` (D14).** On macOS the script reads `ps`, `lsof` and BSD `stat`, uses `gtimeout` or `perl` when `timeout` is missing, and takes the landed list and the managed clones from the store when there is no config. A live process of the user whose cwd `lsof` cannot show keeps every worktree.
- **Unchanged (D15).** The keep rule for volumes, releases, scratch folders, saved failure output and the free-space floor stay as written.

## Release clones and scratch folders

One sweep, the `releases` log line, covers six areas. It removes an entry only when it is
older than 24 hours, no process uses it and it has no live row.

- `~/.devd/deploy/<project>/<commit>-<attempt>`: keep the two newest checkouts for rollback per project and hold incomplete marked runs. For older completed marked runs, keep the output and ownership marker after the checkout expires.
- `~/.devd/coordination/rel*`: directories that hold a `.git`. Logs, patches and files stay. Under critical pressure, old directories with unknown ownership are reported and preserved.
- Old large unowned files (`clean_large_old`, same `releases` line): a `~/.devd/coordination/<name>` folder of 50 MB or more with no `.git` and no marker, an `~/.devd/evidence/*.db` of 50 MB or more, and a `~/.devd/release/<project>/<id>` run folder of any size. Each goes when its newest write is 7 days old, no process or container uses it, and it holds no link out of it, no unsaved change and no unpushed commit. Smaller coordination entries, marked folders, `rel*` clones and other evidence files stay.
- `~/.devd/pmv-scratch/*` and the older entries of `~/.devd/tmp/*` (the kind folders of `devdTemp` are judged by their markers): an entry that names a card (`ABC-12-<hex>`) stays
  while `devd card list --json` lists that card as open (a failed read keeps it). An entry with no card id goes by age. This holds for coordination clones too.
- The system tmp folder (`/tmp`): any entry of the current user, whatever its name, dot names included, and each child of
  `claude-<uid>` and of `claude-<uid>/s` (never those two folders). Its age is the newest write of its whole tree, and it goes
  when that is over 24 hours and nothing uses it. When the free space is under the warning line (30 GiB; read once at the start of the sweep), an entry outside `claude-<uid>` goes after 6 hours instead. A free space that cannot be read keeps 24 hours, and the children of `claude-<uid>` always keep 24 hours. A tree with a socket, and any entry of another user, stays. A symlink in a tree does not keep it: a delete removes the link and never follows it. An entry with a symlink that is itself a git checkout (a `.git` entry directly in it) stays, with one keep line, when it has an unsaved change, a commit no remote branch holds, or a git state that cannot be read.
  `DEVD_CLEANUP_TMPROOT` replaces `/tmp` in tests.

"In use" means a process whose working directory, program, open file, mapping or command line is
under the entry, a running container mount, or the worktree of a running process that points at it.
Nothing else is touched: not `~/work`, `evals`, the ledger, config, `decisions*.md` or proofs. The
log note holds `removed=<path>:<bytes>,...` and `failed=<path>,...`; a failure does not stop the rest.

## Saved failure output

New failure output goes to `~/.devd/tmp/push-output/<card>/<id>/output.txt` and stays 7 days
(`min_age_s` and `max_age_s`), then the owned-folder rule above removes it. Older entries in
`~/.devd/push-output/*` go by the `failed-output` log line, when their own time is 7 days old or
more. No card or process check keeps them longer.

## Backups of the store

The 3 kept backups in `~/.devd/backups` are compressed (`devd-<time>.db.gz`). To restore, run `gzip -dc ~/.devd/backups/devd-<time>.db.gz > ~/.devd/devd.db` with devd stopped.
