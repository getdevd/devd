#!/usr/bin/env bash
# The one disk cleanup of a devd machine. `devd machine sync` installs it as
# ~/.devd/bin/disk-cleanup.sh with one cron entry. The policy is in docs/disk-cleanup.md.
#
# usage: disk-cleanup.sh [--apply]     (without --apply it only says what it would do)
#
# Environment (all optional; the tests set them):
#   DEVD_CLEANUP_SCOPE  `machine` on a machine that only devd uses; without it docker, the system tmp
#                       folder and the Claude folders of the user are left alone
#   DEVD_CLEANUP_LOG   log file (default ~/.devd/disk-cleanup.log); one line per category
#   DEVD_CLEANUP_NOW   the current time as epoch seconds (default: now)
#   DEVD_CLEANUP_PROC  the process table root (default /proc)
#   DEVD_CLEANUP_DEPLOY  override the deploy project folder (default ~/.devd/deploy/<project>)
#   DEVD_CLEANUP_COORD   the coordination folder (default ~/.devd/coordination)
#   DEVD_CLEANUP_PMV, DEVD_CLEANUP_TMP  the pmv-scratch and tmp folders (default under ~/.devd)
#   DEVD_CLEANUP_EVIDENCE, DEVD_CLEANUP_RELEASE  the evidence and release run folders (default under ~/.devd)
#   DEVD_CLEANUP_PUSHOUT  the saved failure output folder (default ~/.devd/push-output)
#   DEVD_CLEANUP_TMPROOT  the system tmp folder whose old scratch entries go (default /tmp)
#   DEVD_CLEANUP_FREE_BYTES  the free space of the home disk (default: read with df)
#   DEVD_CLEANUP_FLOOR_BYTES  the free space under which unused images go, whatever their age
#   DEVD_CLEANUP_OPEN_FILE  the open card file HQ writes on a worker (default ~/.devd/open-cards.txt)
#   DEVD_CLEANUP_LANDED_FILE  the landed card file HQ writes on a worker (default ~/.devd/landed-cards.txt)
#   DEVD_CLEANUP_STORE  the devd store HQ and the Mac read landings from (default ~/.devd/devd.db)
#   DEVD_CLEANUP_UNMARKED_AT  the file that holds the time of the last unmarked-folder listing
#   DEVD_CLEANUP_TARGET_USED_BYTES  the goal for the used disk (default 53687091200, 50 GiB)
#   DEVD_CLEANUP_REPORTED  the file of unowned coordination folders already reported to the EM
# The temp folders of devd (made by devdTemp) are <DEVD_CLEANUP_TMP>/<kind>/<owner>/<id>/, each with a .devd-temp marker.
set -u
# Cron runs with PATH=/usr/bin:/bin; devd lives in /usr/local/bin. Append, so a test stub stays first; the tests set DEVD_CLEANUP_EXTRA_PATH to put stand-ins before every installed tool.
PATH="${DEVD_CLEANUP_EXTRA_PATH:+$DEVD_CLEANUP_EXTRA_PATH:}$PATH:/usr/local/bin"
export PATH

APPLY=0
case "${1:-}" in
  "") ;;
  --apply) APPLY=1 ;;
  *)
    echo "usage: disk-cleanup.sh [--apply]" >&2
    exit 2
    ;;
esac

HOME_DIR="${HOME:?}"
LOG="${DEVD_CLEANUP_LOG:-$HOME_DIR/.devd/disk-cleanup.log}"
NOW="${DEVD_CLEANUP_NOW:-$(date +%s)}"
PROC="${DEVD_CLEANUP_PROC:-/proc}"
DEPLOY="${DEVD_CLEANUP_DEPLOY:-}"
DEPLOY_ROOT="$HOME_DIR/.devd/deploy"
COORD="${DEVD_CLEANUP_COORD:-$HOME_DIR/.devd/coordination}"
KEEP_DEPLOYS=2
MIN_AGE=86400
LOW_SPACE_TMP_AGE=21600
OPEN=""
OPEN_READ=0
OPEN_MAX_AGE=900
PMV="${DEVD_CLEANUP_PMV:-$HOME_DIR/.devd/pmv-scratch}"
SCRATCH="${DEVD_CLEANUP_TMP:-$HOME_DIR/.devd/tmp}"
TMPROOT="${DEVD_CLEANUP_TMPROOT:-/tmp}"
# Only `DEVD_CLEANUP_SCOPE=machine` says that devd alone uses this machine. Without it the run
# is safe for a personal machine: it leaves docker, the system tmp folder and the Claude
# conversations of the user alone. Everything below ~/.devd is cleaned in both scopes.
SCOPE="${DEVD_CLEANUP_SCOPE:-}"
MARKER=.devd-temp
PUSHOUT="${DEVD_CLEANUP_PUSHOUT:-$HOME_DIR/.devd/push-output}"
FAILED_KEEP_DAYS=7
EVIDENCE="${DEVD_CLEANUP_EVIDENCE:-$HOME_DIR/.devd/evidence}"
RELEASE="${DEVD_CLEANUP_RELEASE:-$HOME_DIR/.devd/release}"
LARGE_BYTES=$((50 * 1024 * 1024))
FLOOR_BYTES="${DEVD_CLEANUP_FLOOR_BYTES:-$((15 * 1024 * 1024 * 1024))}"
WARNING_BYTES="${DEVD_CLEANUP_WARNING_BYTES:-$((30 * 1024 * 1024 * 1024))}"
REPORTED="${DEVD_CLEANUP_REPORTED:-$HOME_DIR/.devd/disk-cleanup-reported}"
LANDED_FILE="${DEVD_CLEANUP_LANDED_FILE:-$HOME_DIR/.devd/landed-cards.txt}"
STORE="${DEVD_CLEANUP_STORE:-$HOME_DIR/.devd/devd.db}"
UNMARKED_AT="${DEVD_CLEANUP_UNMARKED_AT:-$HOME_DIR/.devd/disk-cleanup-unmarked-at}"
BIN_DIR="$HOME_DIR/.devd/bin"
TARGET_USED_BYTES="${DEVD_CLEANUP_TARGET_USED_BYTES:-53687091200}"

# macos_protected PATH: true when the host is macOS and PATH is a protected folder of the home
# folder, or below one. Reading these folders makes macOS ask the user for access, so no walk
# of the home folder touches them. It only compares names; it makes no file system call.
HOST_OS="$(uname 2>/dev/null)"
macos_protected() {
  [ "$HOST_OS" = Darwin ] || return 1
  case "$1" in
    "$HOME_DIR"/Library | "$HOME_DIR"/Library/* | "$HOME_DIR"/Desktop | "$HOME_DIR"/Desktop/* | \
      "$HOME_DIR"/Documents | "$HOME_DIR"/Documents/* | "$HOME_DIR"/Downloads | "$HOME_DIR"/Downloads/* | \
      "$HOME_DIR"/Movies | "$HOME_DIR"/Movies/* | "$HOME_DIR"/Music | "$HOME_DIR"/Music/* | \
      "$HOME_DIR"/Pictures | "$HOME_DIR"/Pictures/* | "$HOME_DIR"/Public | "$HOME_DIR"/Public/*) return 0 ;;
  esac
  return 1
}
ORIGIN=devd-origin
ME="$(id -u)"
DAY=86400
KEEP_DAYS=3
# Docker images use a shorter age than worktrees and volumes (KEEP_DAYS).
DOCKER_KEEP_HOURS=24
AGE_FILTER="until=${DOCKER_KEEP_HOURS}h"
# Build cache is pruned by size, not age: a cache that is used every day never turns old.
CACHE_KEEP_STORAGE="${DEVD_CLEANUP_CACHE_KEEP_STORAGE:-5GB}"

stamp() { date -u -d "@$NOW" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$NOW" +%Y-%m-%dT%H:%M:%SZ; }

FREED_LOG=""
# log_line <category> <bytes> [note]: one line per category, in the log and on stdout.
log_line() {
  local line
  line="$(stamp) category=$1 freed_bytes=$2${3:+ $3}"
  echo "$line"
  FREED_LOG="$FREED_LOG$1 $2"$'\n'
  if [ "$APPLY" = 1 ]; then
    mkdir -p "$(dirname "$LOG")" && echo "$line" >>"$LOG"
  fi
}

# mtime_of <path> and uid_of <path>: GNU stat first, then the BSD flags of macOS.
mtime_of() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }
uid_of() { stat -c %u "$1" 2>/dev/null || stat -f %u "$1" 2>/dev/null; }

# run_timeout <seconds> <command...>: `timeout`, else `gtimeout`, else perl's alarm (macOS has none by default).
run_timeout() {
  local secs="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$secs" "$@"
  else
    perl -e 'alarm shift; exec @ARGV' "$secs" "$@"
  fi
}

# to_epoch <timestamp>: epoch seconds of an RFC 3339 time, or nothing.
to_epoch() {
  date -u -d "$1" +%s 2>/dev/null && return 0
  date -j -u -f "%Y-%m-%dT%H:%M:%S" "${1:0:19}" +%s 2>/dev/null
}

# to_bytes: reads "1.5GB" style sizes from stdin words and prints the sum in bytes.
# Docker prints decimal units (kB, MB, GB, TB).
to_bytes() {
  awk '{
    for (i = 1; i <= NF; i++) {
      if (match($i, /^[0-9.]+/) == 0) continue
      n = substr($i, 1, RLENGTH) + 0
      u = toupper(substr($i, RLENGTH + 1))
      m = 1
      if (u ~ /^K/) m = 1000
      else if (u ~ /^M/) m = 1000 * 1000
      else if (u ~ /^G/) m = 1000 * 1000 * 1000
      else if (u ~ /^T/) m = 1000 * 1000 * 1000 * 1000
      sum += n * m
    }
  } END { printf "%.0f\n", sum + 0 }'
}

# prune_bytes <output>: the bytes a docker prune reports as "Total reclaimed space: N".
prune_bytes() {
  printf '%s\n' "$1" | sed -n 's/^Total reclaimed space:[[:space:]]*//p' | to_bytes
}

# run_prune <category> <docker args...>: runs one prune and returns its bytes on stdout.
# Without --apply it prints what it would run to stderr and frees nothing.
run_prune() {
  local out
  if [ "$APPLY" != 1 ]; then
    echo "would run: docker $*" >&2
    echo 0
    return 0
  fi
  out="$(docker "$@" 2>&1)" || {
    echo "docker $* failed" >&2
    echo 0
    return 0
  }
  prune_bytes "$out"
}

# ---- docker ----------------------------------------------------------------

available_bytes() {
  local free="${DEVD_CLEANUP_FREE_BYTES:-}" blocks
  if [ -z "$free" ]; then
    blocks="$(df -Pk "$HOME_DIR" 2>/dev/null | awk 'NR == 2 { print $4 }')" || return 1
    case "$blocks" in '' | *[!0-9]*) return 1 ;; esac
    free=$((blocks * 1024))
  fi
  case "$free" in '' | *[!0-9]*) return 1 ;; esac
  printf '%s\n' "$free"
}

# A failed filesystem reading never makes pruning more aggressive.
under_floor() {
  local free
  free="$(available_bytes)" && [ "$free" -lt "$FLOOR_BYTES" ]
}

# Under the warning line, unused system tmp output goes after 6 hours. A failed reading keeps 24.
under_warning() {
  local free
  free="$(available_bytes)" && [ "$free" -lt "$WARNING_BYTES" ]
}

report_space() {
  local before="$1" after pressure=normal delta
  after="$(available_bytes)" || { log_line filesystem 0 "available_bytes=unknown"; return 0; }
  [ "$after" -ge "$WARNING_BYTES" ] || pressure=warning
  [ "$after" -ge "$FLOOR_BYTES" ] || pressure=critical
  delta=unknown
  [ -z "$before" ] || delta=$((after - before))
  log_line filesystem 0 "available_bytes=$after warning_bytes=$WARNING_BYTES critical_bytes=$FLOOR_BYTES pressure=$pressure observed_delta_bytes=$delta"
}

# ---- the process table ---------------------------------------------------------
# Linux reads /proc (DEVD_CLEANUP_PROC). With no such folder (macOS), `ps` and `lsof` fill a
# snapshot in PS_DIR. With neither, nothing is proven unused: every path stays in use.
PS_DIR=""
PS_OK=0
PROC_MODE=none
if [ -d "$PROC" ]; then
  PROC_MODE=proc
elif command -v ps >/dev/null 2>&1 && command -v lsof >/dev/null 2>&1; then
  PROC_MODE="ps"
fi

ps_cleanup() { [ -z "$PS_DIR" ] || rm -rf -- "${PS_DIR:?}"; }

# ps_snapshot_build: (re)fills PS_DIR: commands, environments, every name lsof lists (working
# directory, program, mapped and open files) and the pids of live processes of this user whose
# working directory lsof does not show (blind). PS_OK is 0 when a tool fails.
ps_snapshot_build() {
  [ "$PROC_MODE" = ps ] || return 0
  PS_OK=0
  if [ -z "$PS_DIR" ]; then
    PS_DIR="$(mktemp -d 2>/dev/null)" || { PS_DIR=""; return 0; }
    trap ps_cleanup EXIT
  fi
  local d="$PS_DIR" pid uid stat cmd
  ps -axww -o pid=,uid=,stat=,command= >"$d/ps.raw" 2>/dev/null || return 0
  ps -axwwE -o pid=,command= >"$d/env" 2>/dev/null || return 0
  lsof -n -P -u "$ME" -F pfn >"$d/lsof.raw" 2>/dev/null
  [ -s "$d/lsof.raw" ] || [ ! -s "$d/ps.raw" ] || return 0
  : >"$d/cmds"
  : >"$d/live"
  while read -r pid uid stat cmd; do
    [ -n "$pid" ] || continue
    printf '%s\n' "$cmd" >>"$d/cmds"
    [ "$uid" = "$ME" ] || continue
    case "$stat" in Z*) continue ;; esac
    [ "$pid" != "$$" ] || continue
    # This script, its subshells and its own ps and lsof are not judged.
    case "$cmd" in *disk-cleanup* | "ps -axww"* | lsof\ *) continue ;; esac
    echo "$pid" >>"$d/live"
  done <"$d/ps.raw"
  : >"$d/names"
  : >"$d/cwds"
  awk -v names="$d/names" -v cwds="$d/cwds" '
    /^p/ { pid = substr($0, 2); next }
    /^f/ { f = substr($0, 2); next }
    /^n/ { print substr($0, 2) >> names; if (f == "cwd") print pid >> cwds }
  ' "$d/lsof.raw"
  grep -vxFf "$d/cwds" "$d/live" >"$d/blind" 2>/dev/null || : >"$d/blind"
  PS_OK=1
}

# procs_known: true when the process table can say what is in use.
procs_known() {
  case "$PROC_MODE" in
    proc) [ -n "$(ls "$PROC" 2>/dev/null)" ] ;;
    ps) [ "$PS_OK" = 1 ] ;;
    *) return 1 ;;
  esac
}

# ps_in_use <path>: true when the ps and lsof snapshot shows a process that uses the path.
ps_in_use() {
  local p="$1" d="$PS_DIR"
  [ "$PS_OK" = 1 ] || return 0
  grep -qF -- "$p" "$d/cmds" && return 0
  awk -v s="DEVD_WORKTREE=$p" '{
    line = $0
    while ((i = index(line, s)) > 0) {
      c = substr(line, i + length(s), 1)
      if (c == "" || c == " ") found = 1
      line = substr(line, i + 1)
    }
  } END { exit found ? 0 : 1 }' "$d/env" && return 0
  awk -v p="$p" '$0 == p || index($0, p "/") == 1 { found = 1 } END { exit found ? 0 : 1 }' "$d/names" && return 0
  [ ! -s "$d/blind" ] || return 0
  return 1
}

# live_build: true when a process runs a docker or buildx build.
live_build() {
  local d
  if [ "$PROC_MODE" = ps ]; then
    [ "$PS_OK" = 1 ] || return 1
    grep -qE '(^|/)docker[^ ]* (buildx |compose )?(build|bake)( |$)|(^|/)buildctl[^ ]* build( |$)' "$PS_DIR/cmds"
    return
  fi
  for d in "$PROC"/[0-9]*; do
    [ -r "$d/cmdline" ] || continue
    tr '\0' ' ' <"$d/cmdline" 2>/dev/null | grep -qE '(^|/)docker[^ ]* (buildx |compose )?(build|bake)( |$)|(^|/)buildctl[^ ]* build( |$)' && return 0
  done
  return 1
}

# builder_names: the local running builders, one per line.
builder_names() {
  local rows
  rows="$(run_timeout 10 docker buildx ls --format '{{json .}}' 2>/dev/null)" || return 0
  python3 -I -c '
import json, re, sys
names = set()
for line in sys.stdin:
    try:
        row = json.loads(line)
        name, nodes = row["Name"], row["Nodes"]
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
            continue
        if row["Driver"] not in {"docker", "docker-container"} or not nodes:
            continue
        if any(node.get("Name") == name for node in nodes) and row["Driver"] != "docker":
            continue
        if all(node.get("Status") == "running" and node.get("Endpoint") in {"default", "unix:///var/run/docker.sock"} for node in nodes):
            names.add(name)
    except (ValueError, TypeError, KeyError, AttributeError):
        continue
print("\n".join(sorted(names))) if names else None
' <<<"$rows"
}

# Inventory local running builders only. Report estimates separately from measured disk gains.
report_builder_cache() {
  local name usage total reclaimable
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    usage="$(run_timeout 10 docker buildx du --builder "$name" 2>/dev/null)" ||
      { log_line builder-cache-inventory 0 "builder=$name estimate=unavailable"; continue; }
    total="$(awk '/^Total:/ { print $2 }' <<<"$usage")"
    reclaimable="$(awk '/^Reclaimable:/ { print $2 }' <<<"$usage")"
    log_line builder-cache-inventory 0 "builder=$name total_estimate=${total:-unknown} reclaimable_estimate=${reclaimable:-unknown}"
  done <<<"$1"
}

# Never `docker volume prune -a`: it removes named volumes. Volumes go one by one below.
clean_docker() {
  local b builders name ref

  # Stopped containers first, so the volumes and images they held can be judged unused.
  log_line containers "$(run_prune container prune -f)"

  b=$(run_prune image prune -f)
  # With a build running we cannot tell which image it uses: no unused image goes. Otherwise an
  # image no container uses goes when it is 24 hours old, or whatever its age when free space is
  # under the floor (a CI image that every run rebuilds never gets old).
  if ! live_build; then
    if under_floor; then
      b=$((b + $(run_prune image prune -af)))
    else
      b=$((b + $(run_prune image prune -af --filter "$AGE_FILTER")))
    fi
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      if [ "$APPLY" != 1 ]; then
        echo "would run: docker image rm $ref" >&2
      else
        docker image rm "$ref" >/dev/null 2>&1 || echo "docker image rm $ref failed" >&2
      fi
    done < <(old_repo_images)
  fi
  log_line images "$b"

  builders="$(builder_names)"
  if live_build; then
    log_line build-cache 0 "skipped: build in progress"
  elif [ -z "$builders" ]; then
    log_line build-cache "$(run_prune builder prune -af --keep-storage "$CACHE_KEEP_STORAGE")"
  else
    while IFS= read -r name; do
      [ -n "$name" ] || continue
      log_line build-cache "$(run_prune buildx prune --builder "$name" -af --keep-storage "$CACHE_KEEP_STORAGE")" "builder=$name"
    done <<<"$builders"
  fi

  log_line volumes "$(clean_volumes)"
  report_builder_cache "$builders"
}

# old_repo_images: the `repo:tag` of each image that no container uses, that is not the newest of
# its repository and is at least 2 hours old. It reads `docker image ls` and `docker ps -a`.
old_repo_images() {
  local images used
  images="$(docker image ls --format '{{.Repository}}:{{.Tag}}|{{.CreatedAt}}' 2>/dev/null)" || return 0
  used="$(docker ps -a --format '{{.Image}}' 2>/dev/null)" || return 0
  python3 -I -c '
import sys
from datetime import datetime
now = int(sys.argv[1])
used = set(sys.argv[2].split())
rows = {}
for line in sys.stdin.read().splitlines():
    ref, _, created = line.partition("|")
    repo, _, tag = ref.rpartition(":")
    if not repo or repo == "<none>" or tag == "<none>":
        continue
    try:
        at = int(datetime.strptime(" ".join(created.split()[:3]), "%Y-%m-%d %H:%M:%S %z").timestamp())
    except ValueError:
        continue
    rows.setdefault(repo, []).append((at, ref))
for repo, items in rows.items():
    items.sort(reverse=True)
    for at, ref in items[1:]:
        if ref not in used and now - at >= 7200:
            print(ref)
' "$NOW" "$used" <<<"$images"
}

# volume_sizes: "<name> <bytes>" per volume, from `docker system df -v`.
volume_sizes() {
  docker system df -v 2>/dev/null | awk '
    /^VOLUME NAME/ { on = 1; next }
    on && NF == 0 { on = 0 }
    on { print $1, $NF }
  ' | while read -r name size; do
    echo "$name $(echo "$size" | to_bytes)"
  done
}

# expires_at <created> <label>: the epoch second a volume is kept until, or nothing when unknown.
expires_at() {
  local created="$1" label="$2" c
  if [ -n "$label" ]; then
    if [[ "$label" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
      # A date alone is kept through the end of that UTC day.
      c=$(to_epoch "${label}T00:00:00Z") || return 1
      echo $((c + DAY))
    else
      to_epoch "$label"
    fi
    return
  fi
  c=$(to_epoch "$created") || return 1
  echo $((c + KEEP_DAYS * DAY))
}

# clean_volumes: removes unused volumes whose keep-until time has passed, and unused
# anonymous volumes. Prints the bytes freed.
clean_volumes() {
  local sizes v info rest created label anon until freed=0 size
  sizes="$(volume_sizes)"
  # `dangling=true` lists the volumes no container, running or stopped, refers to.
  for v in $(docker volume ls -q --filter dangling=true 2>/dev/null); do
    # Docker marks the volume of an anonymous mount with a label of its own. A name proves
    # nothing: a named volume may have a 64-character hex name. No mark: it is named.
    info="$(docker volume inspect -f '{{.CreatedAt}}|{{index .Labels "devd.keep-until"}}|{{range $k, $_ := .Labels}}{{if eq $k "com.docker.volume.anonymous"}}anonymous{{end}}{{end}}' "$v" 2>/dev/null)" || continue
    created="${info%%|*}"
    rest="${info#*|}"
    label="${rest%%|*}"
    anon="${rest#*|}"
    if [ "$anon" = anonymous ] && [ -z "$label" ]; then
      : # anonymous: no keep-until
    else
      until="$(expires_at "$created" "$label")" || {
        echo "keep volume $v: its keep-until time is not readable" >&2
        continue
      }
      if [ "$NOW" -lt "$until" ]; then
        echo "keep volume $v: kept until $until" >&2
        continue
      fi
    fi
    if [ "$APPLY" != 1 ]; then
      echo "would run: docker volume rm $v" >&2
      continue
    fi
    if docker volume rm "$v" >/dev/null 2>&1; then
      size="$(printf '%s\n' "$sizes" | awk -v n="$v" '$1 == n { print $2 }')"
      freed=$((freed + ${size:-0}))
    fi
  done
  echo "$freed"
}

MOUNTS=""
OPEN=""
OPEN_READ=0

# has_config: true when ~/.devd/config.json exists. A machine without it (the Mac) learns its
# projects and clones from the sessions in the local store.
has_config() { [ -f "${DEVD_CLEANUP_CONFIG:-$HOME_DIR/.devd/config.json}" ]; }

# store_read <what>: reads the local devd store read-only (sqlite mode=ro).
#   projects  the distinct project of each session row
#   sessions  "<session id> <cwd>" per session that is not gone
#   clones    the clone of each session cwd laid out as <clone>/.devd/worktrees/<name>
#   landed    "<card> <epoch seconds>" per card with no live session whose newest landing is settled or expired,
#             and per card devd's state shows as ended
#   ended     "<card> <epoch seconds>" per card devd's state shows as ended (card.done, or moved to done or canceled)
store_read() {
  [ -f "$STORE" ] || return 1
  python3 -I - "$STORE" "$1" "$NOW" <<'PYTHON'
import json, os, re, sqlite3, sys, urllib.parse
path, what, now = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    db = sqlite3.connect("file:" + urllib.parse.quote(path) + "?mode=ro", uri=True, timeout=5)

    def ended_cards():
        # A card is ended when its newest card.done or card.moved event is a done event or a move to
        # done or canceled (src/core/store.ts endedCards): a later move out of those reopens it.
        newest = {}
        for eid, at, kind, data in db.execute("SELECT id, at, kind, data FROM events WHERE kind IN ('card.done', 'card.moved') ORDER BY id"):
            try:
                d = json.loads(data)
                card = d["card"]
            except (ValueError, KeyError, TypeError):
                continue
            if isinstance(card, str) and re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9.-]*_)?[A-Z][A-Z0-9]*-[0-9]+", card):
                newest[card] = (int(at), kind == "card.done" or d.get("state") in ("done", "canceled"))
        return sorted((c, at) for c, (at, ended) in newest.items() if ended)

    if what == "projects":
        for (project,) in db.execute("SELECT DISTINCT project FROM sessions WHERE project IS NOT NULL"):
            if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", project):
                print(project)
    elif what == "sessions":
        for sid, cwd in db.execute("SELECT session_id, cwd FROM sessions WHERE state = 'running'"):
            if "\n" not in f"{sid}{cwd}":
                print(sid, cwd)
    elif what == "clones":
        seen = set()
        for (cwd,) in db.execute("SELECT cwd FROM sessions"):
            m = re.fullmatch(r"(/.*)/\.devd/worktrees/[^/]+(?:/.*)?", cwd)
            if m and os.path.isdir(m[1]) and m[1] not in seen and "\n" not in m[1]:
                seen.add(m[1])
                print(os.path.realpath(m[1]))
    elif what == "ended":
        for card, at in ended_cards():
            print(card, at // 1000)
    elif what == "landed":
        listed = set()
        # Settled or expired landings only (src/core/store.ts landedCardsWithoutSession): a PASS
        # for the newest landing commit, a card.done after it, or no PASS 3 days after the
        # newest landing or verdict. Another landed card keeps its worktree.
        live = {c for (c,) in db.execute("SELECT card_id FROM sessions WHERE state = 'running' AND card_id IS NOT NULL")}
        newest = {}
        for eid, at, data in db.execute("SELECT id, at, data FROM events WHERE kind = 'card.landed' ORDER BY id"):
            try:
                d = json.loads(data)
                card = d["card"]
            except (ValueError, KeyError, TypeError):
                continue
            if isinstance(card, str) and re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9.-]*_)?[A-Z][A-Z0-9]*-[0-9]+", card) and card not in live:
                commit = d.get("commit") if isinstance(d, dict) else None
                newest[card] = (eid, int(at), commit)
        done = {}
        for eid, data in db.execute("SELECT id, data FROM events WHERE kind = 'card.done' ORDER BY id"):
            try:
                done[json.loads(data)["card"]] = eid
            except (ValueError, KeyError, TypeError):
                continue
        passed, latest = set(), {}
        for card, sha, verdict, at in db.execute("SELECT card_id, commit_sha, verdict, at FROM pmv_verdicts"):
            if verdict == "PASS":
                passed.add((card, sha))
            latest[card] = max(latest.get(card, 0), int(at))
        for card in sorted(newest):
            eid, at, commit = newest[card]
            settled = done.get(card, 0) > eid or (card, commit) in passed
            if settled or now * 1000 - max(at, latest.get(card, 0)) > 3 * 86400 * 1000:
                print(card, at // 1000)
                listed.add(card)
        # Also each card that devd's own state shows as ended (the tracker stage is not read).
        for card, at in ended_cards():
            if card not in live and card not in listed:
                print(card, at // 1000)
except (sqlite3.Error, OSError):
    sys.exit(1)
PYTHON
}

# project_names: the configured project names, one per line, from ~/.devd/config.json.
project_names() {
  if ! has_config; then store_read projects 2>/dev/null; return 0; fi
  python3 -I -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1])).get("projects", {})))' \
    "${DEVD_CLEANUP_CONFIG:-$HOME_DIR/.devd/config.json}" 2>/dev/null
}

# is_worker: true when ~/.devd/config.json names HQ (the `hq` key), as it does on a worker only.
is_worker() {
  python3 -I -c 'import json,sys; sys.exit(0 if "hq" in json.load(open(sys.argv[1])) else 1)' \
    "${DEVD_CLEANUP_CONFIG:-$HOME_DIR/.devd/config.json}" 2>/dev/null
}

# Read only the configured tracker credentials from the deployment env files.
# These are data files here, even when the installer writes shell quoting.
load_tracker_credentials() {
  local key value
  has_config || return 0
  while IFS= read -r -d '' key && IFS= read -r -d '' value; do
    [ -n "${!key:-}" ] || export "$key=$value"
  done < <(python3 -I - "${DEVD_CLEANUP_CONFIG:-$HOME_DIR/.devd/config.json}" "$HOME_DIR/.devd" <<'PY'
import json, os, pathlib, re, sys

config = json.loads(pathlib.Path(sys.argv[1]).read_text())
keys = {"LINEAR_API_KEY"}
keys.update(connection.get("api_key_env") for connection in (config.get("connections") or {}).values())
values = {}
for filename in ("env", "poll.env"):
    try:
        lines = (pathlib.Path(sys.argv[2]) / filename).read_text().splitlines()
    except OSError:
        continue
    for line in lines:
        match = re.fullmatch(r"\s*(?:export\s+)?([A-Z][A-Z_0-9]*)\s*=\s*(.*?)\s*", line)
        if not match or match[1] not in keys:
            continue
        value = match[2]
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if value and "\0" not in value:
            values[match[1]] = value
for key, value in values.items():
    os.write(sys.stdout.fileno(), f"{key}\0{value}\0".encode())
PY
)
}

# ---- landed cards (D1) ---------------------------------------------------------
# A card name in the lists: a tracker id (ABC-3323) or a card key (ws_ABC-3323).
CARD_NAME_RE='([A-Za-z0-9][A-Za-z0-9.-]*_)?[A-Z][A-Z0-9]*-[0-9]+'
LANDED=""
LANDED_READ=0
LANDED_MAX_AGE=900

# read_landed: fills LANDED ("<card> <epoch seconds>" per line). A worker reads the file HQ
# writes; a missing, invalid or old file is "not read". Any other machine reads the local store.
# When it is not read, no landing rule applies.
read_landed() {
  local mtime contents
  LANDED=""
  LANDED_READ=0
  if is_worker; then
    mtime="$(mtime_of "$LANDED_FILE")" || mtime=""
    if [ -z "$mtime" ] || [ $((NOW - mtime)) -gt "$LANDED_MAX_AGE" ]; then
      echo "warning: no fresh landed card file from HQ; no landing rule applies" >&2
      return 0
    fi
    contents="$(cat -- "$LANDED_FILE" 2>/dev/null)" || return 0
  else
    contents="$(store_read landed 2>/dev/null)" || {
      echo "warning: the local store could not be read; no landing rule applies" >&2
      return 0
    }
  fi
  if printf '%s\n' "$contents" | grep -qEv "^($CARD_NAME_RE [0-9]+)?\$"; then
    echo "warning: the landed card list is invalid; no landing rule applies" >&2
    return 0
  fi
  LANDED="$contents"
  LANDED_READ=1
}

# landed_time <card>: the epoch second of the card's newest landing, or nothing.
landed_time() {
  [ "$LANDED_READ" = 1 ] || return 0
  printf '%s\n' "$LANDED" | awk -v c="$1" '$1 == c { t = $2 } END { if (t != "") print t }'
}

# not_read: warns, and with --apply tells the EM once, that the open cards were not read.
# Every entry that names a card stays.
not_read() {
  OPEN_READ=0
  OPEN=""
  echo "warning: $1; every card worktree stays" >&2
  if [ "$APPLY" = 1 ]; then
    devd tell em "disk cleanup could not read the open cards ($1). It kept every card worktree." >/dev/null 2>&1 || true
  fi
}

# read_open_file: on a worker, fills OPEN from the file HQ writes (ids only, one per line). A
# missing file, or one older than OPEN_MAX_AGE seconds, counts as "not read".
read_open_file() {
  local file="${DEVD_CLEANUP_OPEN_FILE:-$HOME_DIR/.devd/open-cards.txt}" mtime contents
  mtime="$(mtime_of "$file")" || mtime=""
  if [ -z "$mtime" ]; then
    not_read "no open card file from HQ at $file"
    return 0
  fi
  if [ $((NOW - mtime)) -gt "$OPEN_MAX_AGE" ]; then
    not_read "the open card file from HQ is older than 15 minutes"
    return 0
  fi
  if ! contents="$(cat -- "$file")" ||
    printf '%s\n' "$contents" | grep -qEv "^($CARD_NAME_RE)?\$"; then
    not_read "the open card file from HQ is unreadable or invalid"
    return 0
  fi
  OPEN="$contents"
  OPEN_READ=1
}

# A successful command with unexpected JSON is not proof that there are no open cards.
open_card_ids() {
  python3 -I -c '
import json, re, sys
try:
    cards = json.load(sys.stdin)
    if isinstance(cards, dict):
        cards = cards.get("cards")
    if not isinstance(cards, list):
        sys.exit(1)
    ids = [card["id"] for card in cards]
    if not all(isinstance(card, str) and re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9.-]*_)?[A-Z][A-Z0-9]*-[0-9]+", card) for card in ids):
        sys.exit(1)
    print("\n".join(ids))
except (ValueError, KeyError, TypeError):
    sys.exit(1)
'
}

# project_namespace <project>: the namespace the store puts in front of the card ids of the project's
# connection (the workspace of a linear one, file-<name> of any other), or nothing. DEVD_BARE_ID_COMPAT=1
# keeps ids bare, as devd does.
project_namespace() {
  has_config || return 0
  [ "${DEVD_BARE_ID_COMPAT:-}" = 1 ] && return 0
  python3 -I -c '
import json, sys
c = json.load(open(sys.argv[1]))
n = c.get("projects", {}).get(sys.argv[2], {}).get("connection")
k = c.get("connections", {}).get(n) if n else None
if isinstance(k, dict):
    print(k.get("workspace", "") if k.get("kind") == "linear" else "file-" + n)
' "${DEVD_CLEANUP_CONFIG:-$HOME_DIR/.devd/config.json}" "$1" 2>/dev/null
}

# read_open: fills OPEN (one open card id per line). A worker reads the file HQ writes. HQ reads
# `devd card list --json --project <name>` for each configured project. When a read fails, or
# there is no project, OPEN_READ stays 0 and every entry that names a card is kept; the script
# warns, and with --apply tells the EM once.
read_open() {
  if is_worker; then
    read_open_file
    return 0
  fi
  load_tracker_credentials
  local p json project_ids ids="" failed="" names ended ns id key
  names="$(project_names)"
  # The tracker card list prints bare ids; the store holds ids with the connection in front. Each id
  # of a project is compared in the store's form, with the namespace of that project's connection.
  # A project with no known namespace keeps the bare id, so a card of another connection that
  # shares the bare id is never taken out on a guess. OPEN holds the id in that same form.
  ended="$(store_read ended 2>/dev/null | awk '{ print $1 }')" || ended=""
  [ -n "$names" ] || failed="(no project configured)"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if json="$(devd card list --json --project "$p" 2>/dev/null)" &&
      project_ids="$(printf '%s' "$json" | open_card_ids)"; then
      ns="$(project_namespace "$p")"
      while IFS= read -r id; do
        [ -n "$id" ] || continue
        key="$id"
        case "$id" in *_*) ;; *) [ -z "$ns" ] || key="${ns}_${id}" ;; esac
        if [ -n "$ended" ] && printf '%s\n' "$ended" | grep -qxF -- "$key"; then continue; fi
        ids="${ids}${ids:+
}$key"
      done <<<"$project_ids"
    else
      failed="${failed:+$failed, }$p"
    fi
  done <<<"$names"
  if [ -z "$failed" ]; then
    # A card that devd's own state shows as ended is not open, though `card list` still lists the cards
    # closed in the last day (dropped in the loop above). The tracker stage is not read: a manual move
    # there changes nothing.
    OPEN_READ=1
    OPEN="$ids"
    return 0
  fi
  OPEN_READ=0
  OPEN=""
  echo "warning: card read failed for: $failed; every card worktree stays" >&2
  if [ "$APPLY" = 1 ]; then
    devd tell em "disk cleanup could not read the open cards of: $failed. It kept every card worktree." >/dev/null 2>&1 || true
  fi
}

# ---- worktrees -------------------------------------------------------------

# protected <path>: true when the path is, holds or is inside a path that is never removed.
protected() {
  local p="$1" q
  for q in "$HOME_DIR/.claude" "$HOME_DIR/.ssh" "$HOME_DIR/.devd/env" /var/lib/tailscale "$HOME_DIR/.local/share/tailscale"; do
    case "$p/" in "$q"/* | "$q/") return 0 ;; esac
    case "$q/" in "$p"/*) return 0 ;; esac
  done
  return 1
}

# exited <proc dir>: true when the process is a confirmed zombie, or its entry is gone.
# An unreadable or unknown state counts as alive.
exited() {
  local state
  [ -d "$1" ] || return 0
  state="$(sed -n 's/^State:[[:space:]]*\(.\).*/\1/p' "$1/status" 2>/dev/null)"
  case "$state" in Z | X | x) return 0 ;; esac
  return 1
}

# kernel_thread <proc dir>: true when the kernel marks the process as a kernel thread (the
# PF_KTHREAD flag, 0x200000, in field 9 of its stat line). A command line proves nothing: a
# user process can clear it. An unreadable or odd stat line is not a kernel thread.
kernel_thread() {
  local flags
  flags="$(sed -n 's/^[0-9]* (.*) [A-Za-z] [-0-9]* [-0-9]* [-0-9]* [-0-9]* [-0-9]* \([0-9]*\) .*/\1/p' "$1/stat" 2>/dev/null)"
  [ -n "$flags" ] && [ $((flags & 0x200000)) -ne 0 ]
}

# known_blind_helper <proc dir>: true for a helper of this user that is always unreadable and uses
# no worktree or scratch entry: the `(sd-pam)` helper of the user's own systemd, and the
# `tailscaled be-child` helper of an ssh session. in_use and blind_proc both skip it.
known_blind_helper() {
  local d="$1" ppid
  ppid="$(sed -n 's/^PPid:[[:space:]]*//p' "$d/status" 2>/dev/null)"
  if [ "$(cat "$d/comm" 2>/dev/null)" = "(sd-pam)" ] && [ "$(cat "$PROC/${ppid:-0}/comm" 2>/dev/null)" = systemd ]; then
    return 0
  fi
  if [ "$(cat "$d/comm" 2>/dev/null)" = tailscaled ] && tr '\0' ' ' <"$d/cmdline" 2>/dev/null | grep -qF be-child; then
    return 0
  fi
  # The session child "sshd: <user>@<tty>": its cwd cannot be read and it runs no worktree work.
  if [ "$(cat "$d/comm" 2>/dev/null)" = sshd ] && [ "$(tr '\0' ' ' <"$d/cmdline" 2>/dev/null | cut -c1-6)" = "sshd: " ]; then
    return 0
  fi
  return 1
}

# in_use <path>: true when a running process works in the path, runs a file from it, holds a
# file of it open or mapped, or was started for it. The last case covers the session of a
# live worktree: devd starts it with DEVD_WORKTREE set. It is also true when the working
# directory of a live process of this user cannot be read, and for every path when the process
# table is missing: nothing is proven unused then, so nothing is removed.
in_use() {
  local p="$1" d f link m uid
  procs_known || return 0
  # A running container that mounts the path, or a path above it, uses it: its processes
  # run as another user, so the process table does not show it.
  while IFS= read -r m; do
    [ -n "$m" ] || continue
    case "$p/" in "$m"/*) return 0 ;; esac
    case "$m/" in "$p"/*) return 0 ;; esac
  done <<<"$MOUNTS"
  [ "$PROC_MODE" != ps ] || { ps_in_use "$p"; return; }
  for d in "$PROC"/[0-9]*; do
    [ -d "$d" ] || continue
    # Every user can read the command line: a program started with a path of the worktree.
    if [ -r "$d/cmdline" ] && tr '\0' ' ' <"$d/cmdline" 2>/dev/null | grep -qF "$p"; then return 0; fi
    link="$(readlink "$d/cwd" 2>/dev/null)" || {
      # Unreadable: a live process of this user could use the path, so keep every worktree.
      # A process of another user (a root service, for example) is not one of ours and cannot
      # be one of a card session: it does not count. When its owner cannot be read, it counts.
      # An exited process (a zombie stays in the table until its parent reads it) and a kernel
      # thread (no command line, no files in a worktree) do not count either.
      uid="$(sed -n 's/^Uid:[[:space:]]*\([0-9]*\).*/\1/p' "$d/status" 2>/dev/null)"
      [ -z "$uid" ] || [ "$uid" = "$ME" ] || continue
      known_blind_helper "$d" && continue
      if [ -d "$d" ] && ! exited "$d" && ! kernel_thread "$d"; then
        return 0
      fi
      continue
    }
    case "$link/" in "$p"/*) return 0 ;; esac
    for f in "$d/exe" "$d"/fd/*; do
      link="$(readlink "$f" 2>/dev/null)" || continue
      case "$link/" in "$p"/*) return 0 ;; esac
    done
    if [ -r "$d/maps" ] && grep -qF "$p/" "$d/maps" 2>/dev/null; then return 0; fi
    if [ -r "$d/environ" ] && tr '\0' '\n' <"$d/environ" 2>/dev/null | grep -qxF "DEVD_WORKTREE=$p"; then
      return 0
    fi
  done
  return 1
}

# container_mounts: the host path of every mount of every running container.
container_mounts() {
  local ids
  command -v docker >/dev/null 2>&1 || return 0
  ids="$(docker ps -q 2>/dev/null)" || {
    # A stopped daemon runs no container, so nothing mounts a path. Any other failure is unknown.
    docker info 2>&1 | grep -q 'Cannot connect to the Docker daemon' && return 0
    return 1
  }
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' $ids 2>/dev/null
}

dir_bytes() { echo $(($(du -sk "$1" 2>/dev/null | cut -f1) * 1024)); }

# in_open <name>: true when OPEN holds the card of the name. A name that is a card key (connection,
# an underscore, id) matches its own line, or a bare line (a project whose connection is unknown
# cannot be told apart, so the card stays open). A bare name or any other name that holds an id
# matches the bare line or a card key with that id.
in_open() {
  local id
  id="$(card_of "$1")"
  [ -n "$id" ] || return 1
  if [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*_${id}$ ]]; then
    printf '%s\n' "$OPEN" | grep -qxF -e "$id" -e "$1"
  else
    printf '%s\n' "$OPEN" | grep -qxF -e "$id" -e "$1" || printf '%s\n' "$OPEN" | grep -qE -e "_${id}$"
  fi
}

# card_closed <name>: true when the name carries a card id and the open-card list, read in full,
# does not hold it: the card is Done or canceled. A failed read never says closed.
card_closed() {
  [ -n "$(card_of "$1")" ] && [ "$OPEN_READ" = 1 ] && ! in_open "$1"
}

# card_open <name>: true when the name carries a card id and the open-card list holds it.
card_open() {
  [ "$OPEN_READ" = 1 ] && in_open "$1"
}

# known_card <name>: true when the landed list or the open card list, read in full, holds exactly
# this name (a card key, or a tracker id). A card key that no list holds is not an owner.
known_card() {
  [ -n "$1" ] || return 1
  # A bare tracker id keeps the rule it always had (D6): it names its card by itself, and the
  # closed-card rule then judges it by the open list. Only a card key needs a list to know it.
  [ "$1" = "$(card_of "$1")" ] && return 0
  if [ "$LANDED_READ" = 1 ] && printf '%s\n' "$LANDED" | awk -v c="$1" '$1 == c { f = 1 } END { exit f ? 0 : 1 }'; then
    return 0
  fi
  [ "$OPEN_READ" = 1 ] && printf '%s\n' "$OPEN" | grep -qxF -- "$1"
}

# worktree_mark_owner <wt>: the owner in the devd-origin mark of a linked worktree, or nothing. The
# mark is a regular file in the git admin folder of the worktree, outside its working tree.
worktree_mark_owner() {
  local admin owner
  admin="$(sed -n 's/^gitdir:[[:space:]]*//p' "$1/.git" 2>/dev/null)" || return 0
  [ -n "$admin" ] && [ -f "$admin/$ORIGIN" ] && [ ! -L "$admin/$ORIGIN" ] || return 0
  owner="$(marker_field "$admin/$ORIGIN" owner)"
  case "$owner" in
    role-[a-z0-9-]*) printf '%s\n' "$owner" ;;
    *) known_card "$owner" && printf '%s\n' "$owner" ;;
  esac
  return 0
}

# Only recognized worktree locations under the local account are candidates.
# Each candidate still needs a Git link and all normal retention checks.
worktree_paths() {
  local parent directory wt_path seen=$'\n'
  while IFS= read -r -d '' parent; do
    case "$seen" in *$'\n'"$parent"$'\n'*) continue ;; esac
    seen+="$parent"$'\n'
    ! macos_protected "$parent" || continue
    [ -d "$parent" ] && [ ! -L "$parent" ] || continue
    for directory in "$parent"/.devd/worktrees "$parent"/.worktrees; do
      [ ! -L "$parent/.devd" ] && [ -d "$directory" ] && [ ! -L "$directory" ] || continue
      for wt_path in "$directory"/*; do
        [ -d "$wt_path" ] && [ ! -L "$wt_path" ] && printf '%s\0' "$wt_path"
      done
    done
    # A marked linked worktree of a managed primary counts wherever it is.
    if [ -d "$parent/.git" ] && managed_worktree_root "$parent"; then
      while IFS= read -r wt_path; do
        wt_path="${wt_path#worktree }"
        [ "$wt_path" != "$parent" ] || continue
        case "$wt_path" in "$parent"/.devd/worktrees/* | "$parent"/.worktrees/*) continue ;; esac
        [ -d "$wt_path" ] && [ ! -L "$wt_path" ] && [ -n "$(worktree_mark_owner "$wt_path")" ] && printf '%s\0' "$wt_path"
      done < <(git -C "$parent" worktree list --porcelain 2>/dev/null | grep '^worktree ')
    fi
  done < <(
    printf '%s\0' "$HOME_DIR" "$HOME_DIR"/* "$HOME_DIR"/work/* \
      "$HOME_DIR"/queue-repos/* "$HOME_DIR"/queue-repos-*/*
    while IFS= read -r parent; do
      [ -z "$parent" ] || printf '%s\0' "$parent"
    done <<<"$PROJECT_REPOS"
  )
  return 0
}

# A configured checkout, or a provisioned repository in a worker queue root.
managed_worktree_root() {
  local root="$1"
  case "$root" in
    "$HOME_DIR"/queue-repos/* | "$HOME_DIR"/queue-repos-*/*)
      [ -f "$root/.devd/config.json" ] && [ ! -L "$root/.devd" ] && return 0
      ;;
  esac
  printf '%s\n' "$PROJECT_REPOS" | grep -qxF -- "$root"
}

project_repo_paths() {
  if ! has_config; then store_read clones 2>/dev/null; return 0; fi
  python3 -I - "${DEVD_CLEANUP_CONFIG:-$HOME_DIR/.devd/config.json}" <<'PYTHON'
import json, os, sys
try:
    projects = json.load(open(sys.argv[1])).get("projects", {})
    for project in projects.values():
        paths = [project.get("repo")] + [repo.get("path") for repo in (project.get("repos") or {}).values()]
        for path in paths:
            if isinstance(path, str) and os.path.isabs(path) and "\n" not in path:
                print(os.path.realpath(path))
except (OSError, ValueError, AttributeError):
    sys.exit(1)
PYTHON
}

# A clean detached checkout can still be the only reference to a commit.
# Require containment in the configured primary checkout's branch and, when
# it has an upstream, in that upstream as well.
worktree_head_preserved() {
  local wt=$1 primary=$2 head branch upstream remotes
  head="$(git -C "$wt" rev-parse --verify HEAD 2>/dev/null)" || return 1
  branch="$(git -C "$primary" symbolic-ref -q HEAD 2>/dev/null)" || return 1
  git -C "$primary" merge-base --is-ancestor "$head" "$branch" 2>/dev/null || return 1
  remotes="$(git -C "$primary" remote 2>/dev/null)" || return 1
  [ -n "$remotes" ] || return 0
  upstream="$(git -C "$primary" rev-parse --symbolic-full-name '@{upstream}' 2>/dev/null)" || return 1
  case "$upstream" in refs/remotes/*) ;; *) return 1 ;; esac
  git -C "$primary" merge-base --is-ancestor "$head" "$upstream" 2>/dev/null
}

# The Git worktree registration must point back to this checkout. Reading the
# common directory alone would also accept a copied or edited .git link.
registered_worktree() {
  local wt="$1" common="$2" admin registered
  [ ! -L "$wt/.git" ] || return 1
  admin="$(git -C "$wt" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
  case "$admin" in "$common"/worktrees/*) ;; *) return 1 ;; esac
  registered="$(cat "$admin/gitdir" 2>/dev/null)" || return 1
  [ "$registered" = "$wt/.git" ] || return 1
  printf '%s\n' "$admin"
}

worktree_owner() {
  local wt="$1" branch
  branch="$(git -C "$wt" symbolic-ref -q HEAD 2>/dev/null)" || branch=""
  # A legacy worktree is on `devd/<name>`; a current one is on the bare card key.
  case "$branch" in
    refs/heads/devd/*) branch="${branch#refs/heads/devd/}" ;;
    refs/heads/*) branch="${branch#refs/heads/}" ;;
    *) return 0 ;;
  esac
  known_card "$branch" && printf '%s\n' "$branch"
  return 0
}

# head_after <wt> <epoch>: true when the committer time of the head is later than the time, or unknown.
head_after() {
  local ct
  ct="$(git -C "$1" log -1 --format=%ct 2>/dev/null)" || return 0
  case "$ct" in '' | *[!0-9]*) return 0 ;; esac
  [ "$ct" -gt "$2" ]
}

# Send decision details to stderr so the caller can still read the byte total.
worktree_decision() {
  local path="$1" owner="$2" bytes="$3" decision="$4" reason="$5"
  local note
  printf -v note 'decision=%s size_bytes=%s owner=%q path=%q reason=%q' \
    "$decision" "$bytes" "${owner:-unknown}" "$path" "$reason"
  log_line worktree-candidate 0 "$note" >&2
  [ "$decision" != hold ] || echo "keep worktree $path: $reason" >&2
}

# The files devd writes into a worktree's .devd/ folder (src/sessions/worktree.ts DEVD_OWN_PATHS).
# They are not work of the card: a worktree is made with them excluded from git.
DEVD_OWN_PATHS=(/.devd/junit.xml /.devd/setup-done /.devd/gate-admission.tsv /.devd/handoff.md
  /.devd/clean-rebase.json /.devd/card-proposed.md /.devd/check.json '/.devd/check-*.json')

# worktree_exclude <wt>: with --apply, adds the paths to the clone's info/exclude when a line is
# missing. A worktree made before devd wrote them gets them here, before its status is read.
worktree_exclude() {
  local e p
  [ "$APPLY" = 1 ] || return 0
  e="$(git -C "$1" rev-parse --path-format=absolute --git-path info/exclude 2>/dev/null)" || return 0
  mkdir -p "$(dirname "$e")" 2>/dev/null || return 0
  for p in "${DEVD_OWN_PATHS[@]}"; do
    grep -qxF -- "$p" "$e" 2>/dev/null || printf '%s\n' "$p" >>"$e" 2>/dev/null || return 0
  done
}

# worktree_status <wt>: `git status --porcelain` without the untracked devd-owned files. Git's own
# ignore settings apply as they are. Any other file still shows, so work in the worktree holds it.
worktree_status() {
  local out line p own
  out="$(git -C "$1" status --porcelain 2>/dev/null)" || return 1
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    own=0
    if [ "${line:0:3}" = "?? " ]; then
      # Any untracked file of the .devd/ folder is devd's, whatever its name (devd adds new ones).
      case "${line:3}" in .devd/*) own=1 ;; esac
      for p in "${DEVD_OWN_PATHS[@]}"; do
        # shellcheck disable=SC2254
        case "${line:3}" in ${p#/}) own=1 ;; esac
      done
    fi
    [ "$own" = 1 ] || printf '%s\n' "$line"
  done <<<"$out"
}

clean_worktrees() {
  local wt primary common admin owner mark freed=0 b status landed_at why head ref
  MOUNTS="$(container_mounts)" || { printf '0\nskipped=container-mounts-unavailable\n'; return 0; }
  ps_snapshot_build
  while IFS= read -r -d '' wt; do
    # A linked worktree has a .git file. A primary clone has a .git directory: never touched.
    [ -f "$wt/.git" ] || continue
    mark="$(worktree_mark_owner "$wt")"
    owner="${mark:-$(worktree_owner "$wt")}"
    b="$(dir_bytes "$wt")"
    protected "$wt" && { worktree_decision "$wt" "$owner" "$b" hold "protected"; continue; }
    in_use "$wt" && { worktree_decision "$wt" "$owner" "$b" hold "in use"; continue; }
    common="$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || { worktree_decision "$wt" "$owner" "$b" hold "Git directory unavailable"; continue; }
    admin="$(registered_worktree "$wt" "$common")" ||
      { worktree_decision "$wt" "$owner" "$b" hold "Git registration could not be verified"; continue; }
    if [ -e "$admin/devd-codex-staging" ]; then
      worktree_decision "$wt" "$owner" "$b" hold "Codex staging requires coordinator cleanup"
      continue
    fi
    primary="${common%/.git}"
    [ "$primary" = "$wt" ] && continue
    case "$wt" in
      "$primary"/.devd/worktrees/* | "$primary"/.worktrees/*) ;;
      *)
        [ -n "$mark" ] || { worktree_decision "$wt" "$owner" "$b" hold "repository path mismatch"; continue; }
        ;;
    esac
    managed_worktree_root "$primary" ||
      { worktree_decision "$wt" "$owner" "$b" hold "repository is not managed"; continue; }
    # Dirty, or git cannot say: keep.
    worktree_exclude "$wt"
    if ! status="$(worktree_status "$wt")" || [ -n "$status" ]; then
      worktree_decision "$wt" "$owner" "$b" hold "dirty"
      continue
    fi
    if [ -z "$owner" ]; then
      worktree_decision "$wt" "$owner" "$b" hold "ownership_unknown"
      continue
    fi
    case "$owner" in
      role-*) worktree_decision "$wt" "$owner" "$b" hold "owned by a role, not a card"; continue ;;
    esac
    landed_at=""
    [ -z "$mark" ] || landed_at="$(landed_time "$owner")"
    if [ -n "$landed_at" ]; then
      if head_after "$wt" "$landed_at"; then
        worktree_decision "$wt" "$owner" "$b" hold "commit after landing"
        continue
      fi
      why="card landed"
    else
      if [ "$OPEN_READ" != 1 ]; then
        worktree_decision "$wt" "$owner" "$b" hold "the card list was not read"
        continue
      fi
      if card_open "$owner"; then
        worktree_decision "$wt" "$owner" "$b" hold "its card is open"
        continue
      fi
      worktree_head_preserved "$wt" "$primary" ||
        { worktree_decision "$wt" "$owner" "$b" hold "unmerged or unverifiable commit"; continue; }
      why="Git removed the checkout"
    fi
    if [ "$APPLY" != 1 ]; then
      worktree_decision "$wt" "$owner" "$b" preview "eligible for removal"
      echo "would remove: $wt" >&2
      echo "would run: git -C $primary worktree remove $wt" >&2
      continue
    fi
    MOUNTS="$(container_mounts)" || { worktree_decision "$wt" "$owner" "$b" hold "container mounts unavailable"; continue; }
    ps_snapshot_build
    in_use "$wt" && { worktree_decision "$wt" "$owner" "$b" hold "became active"; continue; }
    if ! admin="$(registered_worktree "$wt" "$common")" ||
      [ "${mark:-$(worktree_owner "$wt")}" != "$owner" ] || [ "$(worktree_mark_owner "$wt")" != "$mark" ]; then
      worktree_decision "$wt" "$owner" "$b" hold "Git evidence changed"; continue
    fi
    if [ -n "$landed_at" ]; then
      if head_after "$wt" "$landed_at"; then
        worktree_decision "$wt" "$owner" "$b" hold "commit after landing"; continue
      fi
    elif ! worktree_head_preserved "$wt" "$primary"; then
      worktree_decision "$wt" "$owner" "$b" hold "Git evidence changed"; continue
    fi
    if [ -e "$admin/devd-codex-staging" ]; then
      worktree_decision "$wt" "$owner" "$b" hold "Codex staging requires coordinator cleanup"
      continue
    fi
    # A marked worktree on a detached head keeps its commit: write a ref in the primary first.
    if [ -n "$mark" ] && ! git -C "$wt" symbolic-ref -q HEAD >/dev/null 2>&1; then
      head="$(git -C "$wt" rev-parse --verify HEAD 2>/dev/null)" || head=""
      # One ref per commit: two worktrees of an owner never share one, and an existing ref is not moved.
      ref="refs/devd/removed/$owner-$NOW-${head:0:12}"
      if [ -z "$head" ] || {
        ! git -C "$primary" update-ref "$ref" "$head" "" 2>/dev/null &&
          [ "$(git -C "$primary" rev-parse --verify -q "$ref" 2>/dev/null)" != "$head" ]
      }; then
        worktree_head_preserved "$wt" "$primary" ||
          { worktree_decision "$wt" "$owner" "$b" hold "ref not written"; continue; }
      fi
    fi
    # Untracked files of .devd/ are devd's own and make plain `git worktree remove` refuse. The
    # status is read again here: only those files can be left, so --force loses no work.
    if ! status="$(worktree_status "$wt")" || [ -n "$status" ]; then
      worktree_decision "$wt" "$owner" "$b" hold "dirty"; continue
    fi
    if git -C "$primary" worktree remove --force "$wt" >/dev/null 2>&1; then
      freed=$((freed + b))
      worktree_decision "$wt" "$owner" "$b" removed "$why"
    else
      worktree_decision "$wt" "$owner" "$b" hold "Git refused removal"
    fi
  done < <(worktree_paths)
  echo "$freed"
}

# ---- deploy clones ---------------------------------------------------------

# snapshot_procs: one text file of what the readable processes use: each working directory,
# program, open file, mapped file, command line and DEVD_WORKTREE. A path is in use when it
# occurs in the text. One pass serves every clone, so the cost does not grow with their number.
# A process that cannot be read adds nothing: a clone is ours, and we judge it by what we can see.
snapshot_procs() {
  if [ "$PROC_MODE" = ps ]; then
    [ "$PS_OK" = 1 ] || return 0
    cat "$PS_DIR/cmds" "$PS_DIR/names"
    tr ' ' '\n' <"$PS_DIR/env" | grep '^DEVD_WORKTREE='
    return 0
  fi
  # Each source is read in one batch, so the number of forks does not grow with the processes.
  # A process that ends during the read, or cannot be read, adds nothing.
  # find, not readlink: uutils readlink stops at the first path it cannot read (a process of
  # another user), so the snapshot would hold no link. find goes on to the next path.
  # -H follows a process folder that is itself a link, as the table of a test is.
  find -H "$PROC"/[0-9]* -mindepth 1 -maxdepth 2 -type l \
    \( -name cwd -o -name exe -o -path '*/fd/*' \) -printf '%l\n' 2>/dev/null
  printf '%s\0' "$PROC"/[0-9]*/maps | xargs -0 cat 2>/dev/null | awk '{ print $6 }'
  printf '%s\0' "$PROC"/[0-9]*/cmdline | xargs -0 cat 2>/dev/null | tr '\0' '\n'
  printf '%s\0' "$PROC"/[0-9]*/environ | xargs -0 cat 2>/dev/null | tr '\0' '\n' | grep -a '^DEVD_WORKTREE='
}

# blind_proc: true when a live process of this user cannot be inspected (its cwd is unreadable,
# for example after PR_SET_DUMPABLE=0). It may use any scratch entry, so the /tmp sweep keeps all.
# The `(sd-pam)` helper of the user's own systemd and the `tailscaled be-child` helper of an
# ssh session are always unreadable and do not count: neither uses a scratch entry.
blind_proc() {
  local d uid
  if [ "$PROC_MODE" = ps ]; then
    [ "$PS_OK" = 1 ] || return 0
    [ -s "$PS_DIR/blind" ]
    return
  fi
  for d in "$PROC"/[0-9]*; do
    [ -d "$d" ] || continue
    uid="$(sed -n 's/^Uid:[[:space:]]*\([0-9]*\).*/\1/p' "$d/status" 2>/dev/null)"
    [ "$uid" = "$ME" ] || continue
    readlink "$d/cwd" >/dev/null 2>&1 && continue
    known_blind_helper "$d" && continue
    if [ -d "$d" ] && ! exited "$d" && ! kernel_thread "$d"; then return 0; fi
  done
  return 1
}

# clone_used <clone>: true when the snapshot, a running container's mount, or the worktree of a
# running card (a worktree whose git link points into the clone) uses the clone. It is true for
# every clone when the process table is missing.
clone_used() {
  local clone="$1" m wt gitdir
  procs_known || return 0
  # A live process of this user with no readable working directory may be inside any clone.
  [ "$PROC_MODE" != ps ] || [ ! -s "$PS_DIR/blind" ] || return 0
  while IFS= read -r m; do
    [ -n "$m" ] || continue
    case "$clone/" in "$m"/*) return 0 ;; esac
    case "$m/" in "$clone"/*) return 0 ;; esac
  done <<<"$MOUNTS"
  grep -qF -- "$clone" "$SNAPSHOT" && return 0
  while IFS= read -r -d '' wt; do
    [ -f "$wt/.git" ] || continue
    gitdir="$(sed -n 's/^gitdir:[[:space:]]*//p' "$wt/.git" 2>/dev/null)"
    case "$gitdir/" in "$clone"/*) ;; *) continue ;; esac
    grep -qF -- "$wt" "$SNAPSHOT" && return 0
  done < <(worktree_paths)
  return 1
}

# coord_clone <name> <path>: true for a release clone of the coordination folder: rel*, with a .git.
coord_clone() {
  case "$1" in rel*) [ -e "$2/.git" ] ;; *) return 1 ;; esac
}

# tree_mtime <path>: the newest write time of the entry and of everything under it, in seconds.
tree_mtime() {
  local t
  t="$(find "$1" -printf '%T@\n' 2>/dev/null | cut -d. -f1 | sort -nr | head -n 1)"
  [ -n "$t" ] || t="$(find "$1" -exec stat -f %m {} + 2>/dev/null | sort -nr | head -n 1)"
  echo "${t:-0}"
}

# tmp_names <root>: the names (relative to <root>) of the entries the tmp sweep judges: each entry
# directly under <root>, dot names included, but for claude-<uid> and its s folder, whose children
# are named one by one. The two folders themselves are never named.
tmp_names() {
  local root="$1" c n
  for c in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    [ -e "$c" ] || [ -L "$c" ] || continue
    n="${c##*/}"
    if [ "$n" = "claude-$ME" ] && [ -d "$c" ] && [ ! -L "$c" ]; then
      tmp_children "$root" "$n"
      continue
    fi
    echo "$n"
  done
}

# tmp_children <root> <dir>: the children of <root>/<dir> as names relative to <root>. The child
# s of claude-<uid> is not named: its own children are.
tmp_children() {
  local root="$1" dir="$2" c n
  for c in "$root/$dir"/* "$root/$dir"/.[!.]* "$root/$dir"/..?*; do
    [ -e "$c" ] || [ -L "$c" ] || continue
    n="${c##*/}"
    if [ "$n" = s ] && [ "$dir" = "claude-$ME" ] && [ -d "$c" ] && [ ! -L "$c" ]; then
      tmp_children "$root" "$dir/s"
      continue
    fi
    echo "$dir/$n"
  done
}

# clone_list <root> <kind>: "<mtime> <name>" of each entry the sweep may remove, newest first.
# deploy: a folder named <40-hex-sha>-<n>. coord: a directory named rel* that holds a .git.
# scratch: any directory. tmp: any entry of the system tmp folder, whatever its name, owned by
# this user, not a symlink and with no socket in its tree; its time is the newest write
# of its tree. Any other entry is never listed, so never touched.
clone_list() {
  local root="$1" kind="$2" c name low=0
  # Under the floor, include unowned coordination folders for the report.
  if [ "$kind" = coord ] && under_floor; then low=1; fi
  while IFS= read -r name; do
    c="$root/$name"
    [ ! -L "$c" ] || continue
    { [ -d "$c" ] || { [ "$kind" = tmp ] && [ -e "$c" ]; }; } || continue
    # A kind folder of devdTemp holds owned folders: clean_owned judges them one by one.
    if [ "$kind" != tmp ] && compgen -G "$c/*/*/$MARKER" >/dev/null; then continue; fi
    case "$kind" in
      tmp)
        [ "$(uid_of "$c")" = "$ME" ] || continue
        # A socket in the tree may be live (tmux-<uid>). A symlink is removed, never followed.
        [ -z "$(find "$c" -type s -print -quit 2>/dev/null)" ] || continue
        echo "$(tree_mtime "$c") $name"
        continue
        ;;
      deploy | managed-deploy)
        [[ "$name" =~ ^[0-9a-f]{40}-[0-9]+$ ]] || continue
        if [ "$kind" = managed-deploy ] && [ ! -f "$c/$MARKER" ]; then continue; fi
        if [ -f "$c/$MARKER" ] && [ ! -e "$c/clone" ]; then continue; fi
        ;;
      coord)
        # A flat folder with a devd marker is judged by clean_owned, never held here.
        if [ -f "$c/$MARKER" ] && ! coord_clone "$name" "$c"; then continue; fi
        if ! coord_clone "$name" "$c" && [ "$low" != 1 ]; then continue; fi
        ;;
    esac
    echo "$(mtime_of "$c") $name"
  done < <(if [ "$kind" = tmp ]; then tmp_names "$root"; else for c in "$root"/*; do echo "${c##*/}"; done; fi) | sort -k1,1nr -k2,2r
}

# card_of <name>: the card id in the name, or nothing.
card_of() { printf '%s\n' "$1" | grep -oE '[A-Z][A-Z0-9]*-[0-9]+' | head -n 1; }

# card_live <name>: true when the name carries a card id and that card is open, or when the
# list of open cards could not be read: nothing is removed on a guess. OPEN is one id per line,
# from `devd card list --json`, which lists the open cards only (Done and Canceled are absent).
card_live() {
  [ -n "$(card_of "$1")" ] || return 1
  [ "$OPEN_READ" = 1 ] || return 0
  in_open "$1"
}

# clean_clones <root> <kind>: removes each entry of <root> that is older than 24 hours, not in
# use and has no live row. Deploy clones also keep the newest $KEEP_DEPLOYS. An entry that
# names a card is kept while the card is open. Prints the bytes freed
# on the first line and the audit note on the second.
clean_clones() {
  local root="$1" kind="$2" freed=0 removed="" failed="" held="" n=0 mtime name clone b min_age payload tmp_age="$MIN_AGE"
  # Read once for the sweep. Entries of claude-<uid> keep the full age: a session may sit idle.
  if [ "$kind" = tmp ] && under_warning; then tmp_age="$LOW_SPACE_TMP_AGE"; fi
  if [ "$kind" = tmp ] && blind_proc; then
    echo "keep $root: a live process of this user cannot be inspected" >&2
    echo 0
    echo ""
    return 0
  fi
  while read -r mtime name; do
    clone="$root/$name"
    n=$((n + 1))
    if [[ "$kind" = *deploy ]] && [ "$n" -le "$KEEP_DEPLOYS" ]; then continue; fi
    min_age="$MIN_AGE"
    local ownership_unknown=0
    if [ "$kind" = coord ] && ! coord_clone "$name" "$clone"; then
      min_age=$((FAILED_KEEP_DAYS * DAY))
      ownership_unknown=1
    fi
    if [ "$kind" = tmp ] && [[ "$name" != "claude-$ME/"* ]]; then min_age="$tmp_age"; fi
    [ $((NOW - mtime)) -ge "$min_age" ] || continue
    if [ "$ownership_unknown" = 1 ]; then
      b="$(dir_bytes "$clone")"
      held="${held:+$held,}$clone:$b"
      continue
    fi
    if card_live "$name"; then
      echo "keep $clone: its card is open" >&2
      continue
    fi
    if clone_used "$clone"; then
      echo "keep $clone: in use" >&2
      continue
    fi
    # A checkout with a symlink keeps its unsaved work: judged here so a keep line prints once.
    if [ "$kind" = tmp ] && { [ -e "$clone/.git" ] || [ -L "$clone/.git" ]; } && ! git_work_safe "$clone" \
      && [ -n "$(find "$clone" -type l -print -quit 2>/dev/null)" ]; then
      echo "keep $clone: a git checkout with unsaved work or an unreadable git state" >&2
      continue
    fi
    payload="$clone"
    if [[ "$kind" = *deploy ]] && [ -f "$clone/$MARKER" ]; then
      [ ! -L "$clone/$MARKER" ] && [ "$(marker_field "$clone/$MARKER" owner)" = deploy ] || continue
      # Keep the recorded result and ownership marker after reclaiming the checkout.
      [ -f "$clone/output.txt" ] && [ ! -L "$clone/clone" ] || continue
      payload="$clone/clone"
    fi
    if [ "$APPLY" != 1 ]; then
      echo "would remove: $payload" >&2
      continue
    fi
    b="$(dir_bytes "$payload")"
    if rm -rf -- "${payload:?}" 2>/dev/null && [ ! -e "$payload" ]; then
      freed=$((freed + b))
      removed="${removed:+$removed,}$payload:$b"
    else
      echo "failed to remove $clone" >&2
      failed="${failed:+$failed,}$clone"
    fi
  done < <(clone_list "$root" "$kind")
  echo "$freed"
  printf '%s%s%s\n' "${removed:+removed=$removed }" "${failed:+failed=$failed }" "${held:+ownership_unknown=$held}"
}

# marker_field <marker file> <name>: the value of one name=value line, or nothing.
marker_field() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1; }

# owner_gone <owner>: true when the owner is a card that is Done or canceled, or a pid-<n>
# process that has ended. An owner that cannot be judged is not gone.
owner_gone() {
  local owner="$1"
  if card_closed "$owner"; then return 0; fi
  if [[ "$owner" =~ ^pid-([0-9]+)$ ]]; then
    exited "$PROC/${BASH_REMATCH[1]}" && return 0
  fi
  return 1
}

# flat_unmarked <root>: keeps (says so on stderr) and prints each folder of <root> that has no
# marker, is no release clone and is no <kind>/<owner>/<id> folder.
flat_unmarked() {
  local c
  for c in "$1"/*; do
    [ -d "$c" ] && [ ! -L "$c" ] || continue
    [ ! -e "$c/$MARKER" ] || continue
    ! coord_clone "${c##*/}" "$c" || continue
    ! compgen -G "$c/*/*/$MARKER" >/dev/null || continue
    echo "keep $c: no devd marker" >&2
    echo "$c"
  done
}

# git_work_safe <work tree or bare repo>: false for an unsaved change, a commit no remote branch
# holds, or a git state that cannot be read.
git_work_safe() {
  local g="$1" st lg
  if [ -e "$g/.git" ] || [ -L "$g/.git" ]; then
    st="$(git --no-optional-locks -C "$g" status --porcelain 2>/dev/null)" || return 1
    [ -z "$st" ] || return 1
  fi
  lg="$(git -C "$g" log --branches HEAD --not --remotes --format=%H 2>/dev/null)" || return 1
  [ -z "$lg" ] || return 1
}

# flat_safe <root> <dir>: false when <dir> holds a symlink that leaves it, a git repo with an
# unsaved change or a commit no remote branch holds, or when a git check cannot be read.
flat_safe() {
  local dir="$2" l t g
  while IFS= read -r -d '' l; do
    t="$(readlink -f -- "$l" 2>/dev/null)" || return 1
    case "$t/" in "$dir"/*) ;; *) return 1 ;; esac
  done < <(find "$dir" -type l -print0 2>/dev/null)
  # A work tree has a .git entry. A bare repository has HEAD, objects and refs in the folder itself.
  while IFS= read -r -d '' g; do
    if [ "${g##*/}" = .git ]; then
      g="${g%/.git}"
    else
      [ -d "$g/objects" ] && [ -d "$g/refs" ] || continue
    fi
    git_work_safe "$g" || return 1
  done < <(find "$dir" \( -name .git -o -name HEAD -type f \) -print0 2>/dev/null | while IFS= read -r -d '' g; do
    case "${g##*/}" in .git) printf '%s\0' "$g" ;; *) printf '%s\0' "${g%/HEAD}" ;; esac
  done)
  return 0
}

# clean_owned <root>: removes each folder devdTemp made under <root>/<kind>/<owner>/ when its
# owner is gone, or when it is older than its own limit. The marker file holds the owner, the
# creation time (epoch seconds), max_age_s and min_age_s: the folder is never removed before
# min_age_s, and a folder in use stays. The cleanup holds no list of kinds. Prints the bytes freed
# on the first line and the audit note on the second.
# With a second argument "flat" it reads <root>/<name>/ instead (the coordination folder). A folder
# with no marker is kept. So is one with a symlink out of it, an unsaved change or an unpushed commit.
clean_owned() {
  local root="$1" flat="${2:-}" m dir owner created max min age b freed=0 removed="" failed="" markers
  if blind_proc; then
    echo "keep $root: a live process of this user cannot be inspected" >&2
    echo 0
    echo ""
    return 0
  fi
  if [ "$flat" = flat ]; then
    markers=("$root"/*/"$MARKER")
    flat_unmarked "$root" >/dev/null
  else
    markers=("$root"/*/*/*/"$MARKER")
  fi
  for m in "${markers[@]}"; do
    [ -f "$m" ] && [ ! -L "$m" ] || continue
    dir="${m%/"$MARKER"}"
    [ ! -L "$dir" ] || continue
    if [ "$flat" = flat ]; then
      ! coord_clone "${dir##*/}" "$dir" || continue
    fi
    owner="$(marker_field "$m" owner)"
    created="$(marker_field "$m" created)"
    max="$(marker_field "$m" max_age_s)"
    min="$(marker_field "$m" min_age_s)"
    case "$created" in "" | *[!0-9]*)
      echo "keep $dir: its marker has no creation time" >&2
      continue ;;
    esac
    case "$max" in "" | *[!0-9]*) max=$DAY ;; esac
    case "$min" in "" | *[!0-9]*) min=0 ;; esac
    age=$((NOW - created))
    [ "$age" -ge 0 ] || age=0
    if [ "$age" -lt "$min" ]; then
      echo "keep $dir: younger than its minimum age" >&2
      continue
    fi
    if ! owner_gone "$owner" && [ "$age" -lt "$max" ]; then
      echo "keep $dir: its owner is live and it is younger than its limit" >&2
      continue
    fi
    if clone_used "$dir"; then
      echo "keep $dir: in use" >&2
      continue
    fi
    if [ "$flat" = flat ] && { protected "$dir" || ! flat_safe "$root" "$dir"; }; then
      echo "keep $dir: protected, or it holds a link out of it, an unsaved change or an unpushed commit" >&2
      continue
    fi
    if [ "$APPLY" != 1 ]; then
      echo "would remove: $dir" >&2
      continue
    fi
    b="$(dir_bytes "$dir")"
    if rm -rf -- "${dir:?}" 2>/dev/null && [ ! -e "$dir" ]; then
      freed=$((freed + b))
      removed="${removed:+$removed,}$dir:$b"
      [ "$flat" = flat ] || rmdir "${dir%/*}" "${dir%/*/*}" 2>/dev/null
    else
      echo "failed to remove $dir" >&2
      failed="${failed:+$failed,}$dir"
    fi
  done
  echo "$freed"
  echo "${removed:+removed=$removed}${failed:+${removed:+ }failed=$failed}"
}

# Enumerate the same per-project layout the deploy scheduler creates.
deploy_roots() {
  local project
  if [ -n "$DEPLOY" ]; then
    printf '%s\n' "$DEPLOY:deploy"
    return
  fi
  [ ! -L "$DEPLOY_ROOT" ] || return 0
  for project in "$DEPLOY_ROOT"/*; do
    [ -d "$project" ] && [ ! -L "$project" ] || continue
    if [ "${project##*/}" = devd ]; then
      printf '%s\n' "$project:deploy"
    else
      printf '%s\n' "$project:managed-deploy"
    fi
  done
}

# clean_large_old: removes, once FAILED_KEEP_DAYS old (newest write in the tree) and unused, a
# coordination folder of LARGE_BYTES or more with no .git and no marker, an evidence/*.db of
# LARGE_BYTES or more, and a release/<project>/<id> folder of any size. An entry with a link out
# of it, an unsaved change or an unpushed commit stays. Prints the bytes freed on the first line
# and the audit note on the second.
clean_large_old() {
  local p b newest freed=0 removed="" failed="" kind
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    kind="${p%%|*}"
    p="${p#*|}"
    [ ! -L "$p" ] || continue
    if [ "$kind" != release ]; then
      b="$(dir_bytes "$p")"
      [ "$b" -ge "$LARGE_BYTES" ] || continue
    fi
    if [ "$kind" = coord ]; then
      [ ! -e "$p/$MARKER" ] || continue
      [ -z "$(find "$p" -name .git -print -quit 2>/dev/null)" ] || continue
    fi
    newest="$(newest_mtime "$p")"
    case "$newest" in "" | *[!0-9]*) continue ;; esac
    [ $((NOW - newest)) -ge $((FAILED_KEEP_DAYS * DAY)) ] || continue
    if clone_used "$p"; then
      echo "keep $p: in use" >&2
      continue
    fi
    if protected "$p" || ! flat_safe "${p%/*}" "$p"; then
      echo "keep $p: protected, or it holds a link out of it, an unsaved change or an unpushed commit" >&2
      continue
    fi
    if [ "$APPLY" != 1 ]; then
      echo "would remove: $p" >&2
      continue
    fi
    b="$(dir_bytes "$p")"
    if rm -rf -- "${p:?}" 2>/dev/null && [ ! -e "$p" ]; then
      freed=$((freed + b))
      removed="${removed:+$removed,}$p:$b"
      [ "$kind" != release ] || rmdir "${p%/*}" 2>/dev/null
    else
      echo "failed to remove $p" >&2
      failed="${failed:+$failed,}$p"
    fi
  done < <(
    for p in "$COORD"/*; do [ -d "$p" ] && printf 'coord|%s\n' "$p"; done
    for p in "$EVIDENCE"/*.db; do [ -f "$p" ] && printf 'evidence|%s\n' "$p"; done
    if [ -d "$RELEASE" ] && [ ! -L "$RELEASE" ]; then
      for p in "$RELEASE"/*/*; do [ -d "$p" ] && [ ! -L "${p%/*}" ] && printf 'release|%s\n' "$p"; done
    fi
  )
  echo "$freed"
  echo "${removed:+removed=$removed}${failed:+${removed:+ }failed=$failed}"
}

# clean_releases: the five areas; prints the bytes freed, then one audit note.
clean_releases() {
  local f n t=0 notes="" r root kind
  MOUNTS="$(container_mounts)" || { printf '0\nskipped=container-mounts-unavailable\n'; return 0; }
  SNAPSHOT="$(mktemp)" || return 0
  trap 'rm -f -- "${SNAPSHOT:?}"' EXIT
  ps_snapshot_build
  snapshot_procs >"$SNAPSHOT"
  while IFS= read -r r; do
    root="${r%:*}"
    kind="${r##*:}"
    if [ "$kind" = owned ] || [ "$kind" = flat ]; then
      { IFS= read -r f; IFS= read -r n; } < <(clean_owned "$root" "$kind")
    else
      { IFS= read -r f; IFS= read -r n; } < <(clean_clones "$root" "$kind")
    fi
    t=$((t + ${f:-0}))
    notes="${notes}${notes:+${n:+ }}${n}"
  done < <(
    deploy_roots
    printf '%s\n' "$COORD:coord" "$COORD:flat" "$PMV:scratch" "$SCRATCH:owned" "$SCRATCH:scratch"
    if [ "$SCOPE" = machine ]; then printf '%s\n' "$TMPROOT:tmp"; fi
  )
  { IFS= read -r f; IFS= read -r n; } < <(clean_large_old)
  t=$((t + ${f:-0}))
  notes="${notes}${notes:+${n:+ }}${n}"
  rm -f -- "${SNAPSHOT:?}"
  echo "$t"
  echo "$notes"
}

# clean_failed_output: removes saved failure output (push-output/*) whose own time is
# $FAILED_KEEP_DAYS days old or more, whatever the card or the process table says. Younger
# entries stay. Prints the bytes freed on the first line and the audit note on the second.
clean_failed_output() {
  local entry b freed=0 removed="" failed="" mtime
  for entry in "$PUSHOUT"/*; do
    [ -d "$entry" ] && [ ! -L "$entry" ] || continue
    mtime="$(mtime_of "$entry")"
    [ $((NOW - mtime)) -ge $((FAILED_KEEP_DAYS * DAY)) ] || continue
    if [ "$APPLY" != 1 ]; then
      echo "would remove: $entry" >&2
      continue
    fi
    b="$(dir_bytes "$entry")"
    if rm -rf -- "${entry:?}" 2>/dev/null && [ ! -e "$entry" ]; then
      freed=$((freed + b))
      removed="${removed:+$removed,}$entry:$b"
    else
      failed="${failed:+$failed,}$entry"
    fi
  done
  echo "$freed"
  echo "${removed:+removed=$removed}${failed:+${removed:+ }failed=$failed}"
}

# ---- unowned space ---------------------------------------------------------

# human <bytes>: the size as 1.5GB.
human() {
  awk -v b="$1" 'BEGIN {
    split("B KB MB GB TB", u, " "); i = 1
    while (b >= 1000 && i < 5) { b /= 1000; i++ }
    printf (i == 1 ? "%d%s" : "%.1f%s"), b, u[i]
  }'
}

# report_unmarked: tells the EM once about coordination folders with no devd marker (the largest
# ten not yet reported). It removes nothing. The REPORTED file remembers what was sent.
report_unmarked() {
  local p top line=""
  [ "$APPLY" = 1 ] || return 0
  top="$(flat_unmarked "$COORD" 2>/dev/null | while IFS= read -r p; do
    grep -qxF -- "$p" "$REPORTED" 2>/dev/null || echo "$(dir_bytes "$p") $p"
  done | sort -k1,1nr | head -n 10 | sed 's/^[0-9]* //')"
  [ -n "$top" ] || return 0
  while IFS= read -r p; do line="${line:+$line; }$p"; done <<<"$top"
  if devd tell em "disk cleanup keeps these unowned coordination folders (no devd marker): $line. A folder is reclaimed only when it holds a marker; decide which to keep." >/dev/null 2>&1; then
    mkdir -p "$(dirname "$REPORTED")"
    printf '%s\n' "$top" >>"$REPORTED"
  fi
}

# ---- marked clones (D8) ------------------------------------------------------

# marked_clone_owner <dir>: the owner in `.git/devd-origin` of a clone, or nothing.
marked_clone_owner() {
  local f="$1/.git/$ORIGIN" owner
  [ -d "$1/.git" ] && [ ! -L "$1/.git" ] && [ -f "$f" ] && [ ! -L "$f" ] || return 0
  owner="$(marker_field "$f" owner)"
  case "$owner" in
    role-[a-z0-9-]*) printf '%s\n' "$owner" ;;
    *) [ "$owner" = "$(card_of "$owner")" ] && printf '%s\n' "$owner" ;;
  esac
  return 0
}

# home_folders: each folder of depth 1 or 2 under ~ that is no symlink and not under ~/.devd.
home_folders() {
  local c d
  for c in "$HOME_DIR"/* "$HOME_DIR"/.[!.]*; do
    ! macos_protected "$c" || continue
    [ -d "$c" ] && [ ! -L "$c" ] || continue
    [ "$c" != "$HOME_DIR/.devd" ] || continue
    printf '%s\n' "$c"
    for d in "$c"/*; do
      [ -d "$d" ] && [ ! -L "$d" ] && printf '%s\n' "$d"
    done
  done
}

clone_decision() {
  local path="$1" owner="$2" bytes="$3" decision="$4" reason="$5" freed=0 note
  [ "$decision" != removed ] || freed="$bytes"
  printf -v note 'decision=%s size_bytes=%s owner=%q path=%q reason=%q' \
    "$decision" "$bytes" "${owner:-unknown}" "$path" "$reason"
  log_line clones "$freed" "$note"
}

# clean_marked_clones: removes each clone devd marked (D3) whose card is closed or landed, once
# nothing holds work in it. A clone with an unsaved change, a stash, or a commit that no remote
# branch holds (any ref, tags too) stays.
clean_marked_clones() {
  local c owner b lg wts
  MOUNTS="$(container_mounts)" || { log_line clones 0 "skipped=container-mounts-unavailable"; return 0; }
  ps_snapshot_build
  SNAPSHOT="$(mktemp)" || return 0
  snapshot_procs >"$SNAPSHOT"
  while IFS= read -r c; do
    [ -d "$c" ] || continue
    owner="$(marked_clone_owner "$c")"
    [ -n "$owner" ] || continue
    b="$(dir_bytes "$c")"
    case "$owner" in role-*) clone_decision "$c" "$owner" "$b" hold "owned by a role, not a card"; continue ;; esac
    protected "$c" && { clone_decision "$c" "$owner" "$b" hold "protected"; continue; }
    if ! card_closed "$owner" && [ -z "$(landed_time "$owner")" ]; then
      clone_decision "$c" "$owner" "$b" hold "its card is not closed or landed"
      continue
    fi
    if printf '%s\n' "$PROJECT_REPOS" | grep -qxF -- "$c" || managed_worktree_root "$c"; then
      clone_decision "$c" "$owner" "$b" hold "configured repository"
      continue
    fi
    wts="$(git -C "$c" worktree list --porcelain 2>/dev/null | grep -c '^worktree ')" || wts=0
    if [ "${wts:-0}" -ne 1 ]; then
      clone_decision "$c" "$owner" "$b" hold "linked worktrees"
      continue
    fi
    if ! flat_safe "$c" "$c"; then
      clone_decision "$c" "$owner" "$b" hold "unsaved change, link out of it, or unpushed commit"
      continue
    fi
    lg="$(git -C "$c" log --all --not --remotes --format=%H 2>/dev/null)" || lg="unknown"
    if [ -n "$lg" ] || [ -n "$(git -C "$c" stash list 2>/dev/null)" ]; then
      clone_decision "$c" "$owner" "$b" hold "stash or unpushed ref"
      continue
    fi
    if clone_used "$c"; then
      clone_decision "$c" "$owner" "$b" hold "in use"
      continue
    fi
    if [ "$APPLY" != 1 ]; then
      clone_decision "$c" "$owner" "$b" preview "eligible for removal"
      continue
    fi
    if rm -rf -- "${c:?}" 2>/dev/null && [ ! -e "$c" ]; then
      clone_decision "$c" "$owner" "$b" removed "card closed or landed"
    else
      clone_decision "$c" "$owner" "$b" hold "removal failed"
    fi
  done < <(home_folders)
  rm -f -- "${SNAPSHOT:?}"
}

# ---- devd versions (D10) -----------------------------------------------------

# real_path <path>: the resolved path, or nothing.
real_path() { python3 -I -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1" 2>/dev/null; }

# clean_bins: removes the old devd versions of ~/.devd/bin that nothing needs. It runs under the
# install lock the installer takes; when the lock is held, or flock is missing, it removes nothing.
clean_bins() {
  local bin v name linked l target freed=0 removed="" b mtime
  [ -d "$BIN_DIR" ] || return 0
  if ! command -v flock >/dev/null 2>&1; then log_line bins 0 "skipped=install-lock"; return 0; fi
  exec 8>"$BIN_DIR/.lock" 2>/dev/null || { log_line bins 0 "skipped=install-lock"; return 0; }
  if ! flock -n 8; then
    exec 8>&-
    log_line bins 0 "skipped=install-lock"
    return 0
  fi
  bin="$(real_path "$BIN_DIR")"
  linked=""
  for l in "$HOME_DIR/.local/bin/devd" /usr/local/bin/devd; do
    target="$(real_path "$l")"
    case "$target" in "$bin"/*) v="${target#"$bin"/}"; linked="$linked ${v%%/*} " ;; esac
  done
  if [ -z "$linked" ]; then
    exec 8>&-
    log_line bins 0 "skipped=no-linked-version"
    return 0
  fi
  procs_known || { exec 8>&-; log_line bins 0 "skipped=process-table-unavailable"; return 0; }
  ps_snapshot_build
  for v in "$bin"/*; do
    [ -d "$v" ] && [ ! -L "$v" ] || continue
    name="${v##*/}"
    [[ "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+.][A-Za-z0-9.-]+)?$ ]] || continue
    case "$linked" in *" $name "*) continue ;; esac
    mtime="$(mtime_of "$v")" || continue
    [ $((NOW - mtime)) -ge "$DAY" ] || continue
    in_use "$v" && continue
    if [ "$APPLY" != 1 ]; then
      echo "would remove: $v" >&2
      continue
    fi
    b="$(dir_bytes "$v")"
    if rm -rf -- "${v:?}" 2>/dev/null && [ ! -e "$v" ]; then
      freed=$((freed + b))
      removed="${removed:+$removed,}$v:$b"
    fi
  done
  exec 8>&-
  log_line bins "$freed" "${removed:+removed=$removed}"
}

# ---- unmarked folders (D9) ---------------------------------------------------

# report_unmarked_folders: once per 7 days, one log line per folder of depth 1 or 2 under ~ that
# devd did not mark, is over 5 GB and has been idle for 14 days. It removes and sends nothing.
report_unmarked_folders() {
  local last c kb bytes newest t idle f
  last="$(cat -- "$UNMARKED_AT" 2>/dev/null)"
  case "$last" in '' | *[!0-9]*) last=0 ;; esac
  [ $((NOW - last)) -ge $((7 * DAY)) ] || return 0
  while IFS= read -r c; do
    [ -d "$c" ] || continue
    [ -z "$(marked_clone_owner "$c")" ] || continue
    newest=0
    for f in "$c" "$c/.git/HEAD" "$c/.git/index"; do
      [ -e "$f" ] || continue
      t="$(mtime_of "$f")" || continue
      [ "$t" -le "$newest" ] || newest="$t"
    done
    idle=$(((NOW - newest) / DAY))
    [ "$idle" -ge 14 ] || continue
    kb="$(du -sk "$c" 2>/dev/null | cut -f1)"
    case "$kb" in '' | *[!0-9]*) continue ;; esac
    bytes=$((kb * 1024))
    [ "$bytes" -gt $((5 * 1024 * 1024 * 1024)) ] || continue
    log_line unmarked 0 "path=$(printf '%q' "$c") estimated_bytes=$bytes idle_days=$idle"
  done < <(home_folders)
  if [ "$APPLY" = 1 ]; then
    mkdir -p "$(dirname "$UNMARKED_AT")" && echo "$NOW" >"$UNMARKED_AT"
  fi
  return 0
}

# ---- dead tmux sockets and old transcripts (D3, D4, D5) ---------------------------
# The numbers of days come from the config through the cron entry (`cleanup.retention_days`,
# `cleanup.transcript_archive_days`). Without a valid one the category is skipped.
RETENTION_DAYS="${DEVD_CLEANUP_RETENTION_DAYS:-}"
TRANSCRIPTS_MODE="${DEVD_CLEANUP_TRANSCRIPTS:-archive}"
ARCHIVE_DAYS="${DEVD_CLEANUP_TRANSCRIPT_ARCHIVE_DAYS:-}"
TMUX_DIR="${DEVD_CLEANUP_TMUX_DIR:-${TMUX_TMPDIR:-/tmp}/tmux-$ME}"
CLAUDE_PROJECTS="${DEVD_CLEANUP_CLAUDE_PROJECTS:-$HOME_DIR/.claude/projects}"
ARCHIVE_DIR="${DEVD_CLEANUP_TRANSCRIPT_ARCHIVE:-$HOME_DIR/.devd/transcript-archive}"
SOCK_GEN=""
LIVE_TEXT=""
LIVE_MANGLED=""

# devd_worktree_folder <name>: true when a Claude folder name is the path of a devd worktree
# (`<repo>/.devd/worktrees/<card>` of a project repo) or of a folder below ~/.devd, written as
# Claude writes it: every other character is "-". A name that only holds that text is not enough.
devd_worktree_folder() {
  local repo mangled
  mangled="$(printf '%s' "$HOME_DIR/.devd" | sed 's/[^A-Za-z0-9]/-/g')"
  case "$1" in "$mangled"-*) return 0 ;; esac
  while IFS= read -r repo; do
    [ -n "$repo" ] || continue
    mangled="$(printf '%s' "$repo" | sed 's/[^A-Za-z0-9]/-/g')"
    case "$1" in "$mangled"--devd-worktrees-*) return 0 ;; esac
  done <<<"$PROJECT_REPOS"
  return 1
}

whole_days() { case "$1" in '' | *[!0-9]* | 0 | 0[0-9]*) return 1 ;; *) return 0 ;; esac; }

# live_text_build: fills LIVE_TEXT with what the running processes and the live sessions of the
# store say (command lines, environments, working directories, session ids and folders), and
# LIVE_MANGLED with the same text as Claude writes a folder name (every other character is "-").
# Returns 1 when the process table cannot say what runs: then nothing is judged dead.
live_text_build() {
  local d
  procs_known || return 1
  if [ "$PROC_MODE" = ps ]; then
    [ ! -s "$PS_DIR/blind" ] || return 1
    LIVE_TEXT="$(cat "$PS_DIR/cmds" "$PS_DIR/env" "$PS_DIR/names" 2>/dev/null)"
  else
    LIVE_TEXT="$(
      for d in "$PROC"/[0-9]*; do
        [ -d "$d" ] || continue
        tr '\0' ' ' <"$d/cmdline" 2>/dev/null
        echo
        tr '\0' '\n' <"$d/environ" 2>/dev/null
        readlink "$d/cwd" 2>/dev/null
      done
    )"
  fi
  if [ -f "$STORE" ]; then
    LIVE_TEXT="$LIVE_TEXT
$(store_read sessions 2>/dev/null)" || true
  fi
  LIVE_MANGLED="$(printf '%s\n' "$LIVE_TEXT" | sed 's/[^A-Za-z0-9]/-/g')"
}

# newest_mtime <dir>: the newest modification time of the folder and everything in it.
newest_mtime() {
  { find "$1" -exec stat -c %Y {} + 2>/dev/null || find "$1" -exec stat -f %m {} + 2>/dev/null; } |
    sort -n | tail -n 1
}

socket_decision() {
  local note
  printf -v note 'decision=%s path=%q age_s=%s retention_days=%s server=%s live_session=%s reason=%q generation=%s' "$@" "$SOCK_GEN"
  log_line socket-candidate 0 "$note"
}

# clean_sockets: removes each `devd-*` tmux socket file that no server answers on, that is older
# than the retention and whose session id is in no live session. The log holds one line per
# socket with its age, the retention, the answer of the server and the liveness.
clean_sockets() {
  local sock id mtime age server live count=0
  if ! whole_days "$RETENTION_DAYS"; then
    log_line sockets 0 "skipped=no-retention-days"
    return 0
  fi
  if ! live_text_build; then
    log_line sockets 0 "skipped=process-table-unknown"
    return 0
  fi
  if [ -d "$TMUX_DIR" ] && [ ! -L "$TMUX_DIR" ]; then
    for sock in "$TMUX_DIR"/devd-*; do
      [ -S "$sock" ] && [ ! -L "$sock" ] || continue
      id="${sock##*/devd-}"
      mtime="$(mtime_of "$sock")" || continue
      # The generation names this very file: a socket made later at the same path has another inode.
      SOCK_GEN="$(stat -c %i "$sock" 2>/dev/null || stat -f %i "$sock" 2>/dev/null):$mtime"
      # A relative name keeps the path short: a socket path over about 100 characters cannot be opened.
      age=$((NOW - mtime))
      # A socket made after this run began is newer than the run: its age is 0, never negative.
      [ "$age" -ge 0 ] || age=0
      if ! command -v tmux >/dev/null 2>&1; then
        server=unknown
      elif (cd "$TMUX_DIR" && run_timeout 5 tmux -S "devd-$id" list-sessions) >/dev/null 2>&1; then
        server=answers
      else
        server=none
      fi
      live=no
      printf '%s\n' "$LIVE_TEXT" | grep -qF -- "$id" && live=yes
      if [ "$server" != none ]; then
        socket_decision hold "$sock" "$age" "$RETENTION_DAYS" "$server" "$live" "a server answers on it"
      elif [ "$live" = yes ]; then
        socket_decision hold "$sock" "$age" "$RETENTION_DAYS" "$server" "$live" "its session is live"
      elif [ "$age" -lt $((RETENTION_DAYS * DAY)) ]; then
        socket_decision hold "$sock" "$age" "$RETENTION_DAYS" "$server" "$live" "younger than the retention"
      elif [ "$APPLY" != 1 ]; then
        socket_decision preview "$sock" "$age" "$RETENTION_DAYS" "$server" "$live" "eligible for removal"
      elif rm -f -- "$sock"; then
        socket_decision removed "$sock" "$age" "$RETENTION_DAYS" "$server" "$live" "dead and old"
        count=$((count + 1))
      else
        socket_decision hold "$sock" "$age" "$RETENTION_DAYS" "$server" "$live" "removal failed"
      fi
    done
  fi
  log_line sockets 0 "count=$count retention_days=$RETENTION_DAYS"
}

# archive_folder <name>: writes <archive dir>/<name>.<time>-<pid>.tar.gz from the folder, a new
# file each time, so an earlier archive of the same folder keeps its own age. The archive is as old
# as the clock of this run says, so its own age counts from now. It is a .part file until whole.
archive_folder() {
  local part="$ARCHIVE_DIR/$1.$NOW-$$.tar.gz.part" stamp
  mkdir -p "$ARCHIVE_DIR" || return 1
  tar -czf "$part" -C "$CLAUDE_PROJECTS" -- "$1" 2>/dev/null || return 1
  if ! touch -d "@$NOW" "$part" 2>/dev/null; then
    stamp="$(date -r "$NOW" +%Y%m%d%H%M.%S)" && touch -t "$stamp" "$part" || return 1
  fi
  mv -f "$part" "$ARCHIVE_DIR/$1.$NOW-$$.tar.gz"
}

# clean_transcripts: a Claude transcript folder whose session is not live and that nothing wrote
# to for the retention is archived (`cleanup.transcripts` = archive) or removed (= delete). An
# archive goes after `cleanup.transcript_archive_days`.
clean_transcripts() {
  local dir name newest age bytes freed=0 changed=0 gone=0 f mtime skipped=0
  if ! whole_days "$RETENTION_DAYS" || ! whole_days "$ARCHIVE_DAYS"; then
    log_line transcripts 0 "skipped=no-retention-days"
    return 0
  fi
  case "$TRANSCRIPTS_MODE" in archive | delete) ;; *)
    log_line transcripts 0 "skipped=bad-transcripts-setting"
    return 0
    ;;
  esac
  if ! live_text_build; then
    log_line transcripts 0 "skipped=process-table-unknown"
    return 0
  fi
  if [ -d "$CLAUDE_PROJECTS" ] && [ ! -L "$CLAUDE_PROJECTS" ]; then
    for dir in "$CLAUDE_PROJECTS"/*/; do
      dir="${dir%/}"
      [ -d "$dir" ] && [ ! -L "$dir" ] || continue
      name="${dir##*/}"
      # Off a fleet machine only the folders of devd worktrees go (a worktree
      # is `<repo>/.devd/worktrees/<card>` of a project repo).
      if [ "$SCOPE" != machine ]; then
        devd_worktree_folder "$name" || { skipped=$((skipped + 1)); continue; }
      fi
      printf '%s\n' "$LIVE_MANGLED" | grep -qF -- "$name" && continue
      newest="$(newest_mtime "$dir")"
      case "$newest" in '' | *[!0-9]*) continue ;; esac
      age=$((NOW - newest))
      [ "$age" -ge $((RETENTION_DAYS * DAY)) ] || continue
      bytes="$(dir_bytes "$dir")"
      [ "$APPLY" = 1 ] || { echo "would $TRANSCRIPTS_MODE: $dir" >&2; continue; }
      if [ "$TRANSCRIPTS_MODE" = archive ] && ! archive_folder "$name"; then
        rm -f -- "${ARCHIVE_DIR:?}/${name:?}.$NOW-$$.tar.gz.part"
        continue
      fi
      rm -rf -- "$dir" && { freed=$((freed + bytes)); changed=$((changed + 1)); }
    done
  fi
  if [ -d "$ARCHIVE_DIR" ] && [ ! -L "$ARCHIVE_DIR" ]; then
    for f in "$ARCHIVE_DIR"/*.tar.gz; do
      [ -f "$f" ] && [ ! -L "$f" ] || continue
      mtime="$(mtime_of "$f")" || continue
      [ $((NOW - mtime)) -ge $((ARCHIVE_DAYS * DAY)) ] || continue
      [ "$APPLY" = 1 ] || { echo "would remove archive: $f" >&2; continue; }
      rm -f -- "$f" && gone=$((gone + 1))
    done
  fi
  [ "$SCOPE" = machine ] || log_line transcripts 0 "skipped=personal-machine folders=$skipped"
  log_line transcripts "$freed" "mode=$TRANSCRIPTS_MODE count=$changed archives_removed=$gone retention_days=$RETENTION_DAYS archive_days=$ARCHIVE_DAYS"
}

# used_bytes: the size of the disk of the home folder minus the available bytes.
used_bytes() {
  local avail blocks
  avail="$(available_bytes)" || return 1
  blocks="$(df -Pk "$HOME_DIR" 2>/dev/null | awk 'NR == 2 { print $2 }')"
  case "$blocks" in '' | *[!0-9]*) return 1 ;; esac
  echo $((blocks * 1024 - avail))
}

# largest_entries: the five largest entries directly under the home folder (without .devd), under
# ~/.devd and under the tmp root, as `<path>:<bytes>:<idle_days>`, largest first. It only reads.
largest_entries() {
  local root e b n
  for root in "$HOME_DIR" "$HOME_DIR/.devd" "$TMPROOT"; do
    for e in "$root"/* "$root"/.[!.]*; do
      [ -e "$e" ] && [ ! -L "$e" ] || continue
      [ "$e" != "$HOME_DIR/.devd" ] || continue
      ! macos_protected "$e" || continue
      b="$(dir_bytes "$e")"
      n="$(newest_mtime "$e")"
      case "$n" in '' | *[!0-9]*) n="$NOW" ;; esac
      [ "$n" -le "$NOW" ] || n="$NOW"
      printf '%s %s %s\n' "$b" "$(((NOW - n) / DAY))" "$(printf '%q' "$e")"
    done
  done | sort -rn -k1,1 | head -n 5 | awk '{ p = $0; sub(/^[0-9]+ [0-9]+ /, "", p); printf "%s%s:%s:%s", (NR > 1 ? "," : ""), p, $1, $2 } END { print "" }'
}

# report_target: one `category=target` line: the used disk against the goal, what each category
# freed in this run and, when over the goal, the largest entries. It only reports.
report_target() {
  local used over=no freed note largest
  [ "$APPLY" = 1 ] || return 0
  used="$(used_bytes)" || { log_line target 0 "used_bytes=unknown target_bytes=$TARGET_USED_BYTES"; return 0; }
  [ "$used" -le "$TARGET_USED_BYTES" ] || over=yes
  freed="$(printf '%s' "$FREED_LOG" | awk '$1 != "filesystem" && $1 != "target" { if (!($1 in s)) o[++n] = $1; s[$1] += $2 } END { for (i = 1; i <= n; i++) printf "%s%s:%.0f", (i > 1 ? "," : ""), o[i], s[o[i]] }')"
  note="used_bytes=$used target_bytes=$TARGET_USED_BYTES over=$over freed=${freed:--}"
  if [ "$over" = yes ]; then
    largest="$(largest_entries)"
    note="$note largest=${largest:--}"
  fi
  log_line target 0 "$note"
}

SPACE_BEFORE="$(available_bytes)" || SPACE_BEFORE=""
PROJECT_REPOS="$(project_repo_paths 2>/dev/null)" || PROJECT_REPOS=""
read_open
read_landed
ps_snapshot_build
if [ "$SCOPE" != machine ]; then
  log_line docker 0 "skipped=personal-machine"
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  clean_docker
else
  log_line docker 0 "skipped: docker not available"
fi
[ "$SCOPE" = machine ] || log_line tmp 0 "skipped=personal-machine"
{
  IFS= read -r worktrees_freed
  IFS= read -r worktrees_note
} < <(clean_worktrees)
log_line worktrees "${worktrees_freed:-0}" "${worktrees_note:-}"
{
  IFS= read -r releases_freed
  IFS= read -r releases_note
} < <(clean_releases)
log_line releases "${releases_freed:-0}" "${releases_note:-}"
{
  IFS= read -r failed_freed
  IFS= read -r failed_note
} < <(clean_failed_output)
log_line failed-output "${failed_freed:-0}" "${failed_note:-}"
clean_sockets
clean_transcripts
clean_marked_clones
clean_bins
report_unmarked
report_unmarked_folders
report_space "$SPACE_BEFORE"
report_target
