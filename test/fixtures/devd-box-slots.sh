# A verbatim copy of scripts/devd-box-slots.sh of the old queue system (plugin 0.36.27),
# except that the two lines which source its bash-4 check and its mkdir-lock helper are
# removed: the flock path does not use them. Do not edit it.
# The per-box child cap. Sourced by devd-q-launch.sh, never executed.
#
# Every child launched on this machine holds one slot file in
# <box dir>/slots/. The box dir is ~/.devd/box, or DEVD_BOX_DIR for tests. A
# slot file holds two lines: the session name and the launcher's pid. The cap
# is read on every launch, so a change needs no restart.
#
# A slot file is stale only when its tmux session does not exist AND its
# launcher pid is dead. The launcher writes its slot before tmux has the
# session, so a live pid keeps the slot even with no session yet.
# shellcheck shell=bash

DEVD_BOX_SLOT_FILE=""
DEVD_BOX_LOCK_MODE=""

devd_box_dir() {
  printf '%s' "${DEVD_BOX_DIR:-$HOME/.devd/box}"
}

# Prints the cap. Returns 2 and prints `bad box cap: <value>` on a bad value.
devd_box_cap() {
  local raw json="${DEVD_BOX_JSON:-$HOME/.devd/box.json}"
  if [ -n "${DEVD_BOX_MAX_CHILDREN+x}" ]; then
    raw="$DEVD_BOX_MAX_CHILDREN"
  elif [ -f "$json" ]; then
    if ! raw=$(jq -r 'if type == "object" and has("max_children") then (.max_children | tostring) else "unset" end' "$json" 2>/dev/null); then
      echo "bad box cap: unreadable $json" >&2
      return 2
    fi
    if [ "$raw" = unset ]; then raw=2; fi
  else
    raw=2
  fi
  case "$raw" in
    ''|*[!0-9]*) echo "bad box cap: $raw" >&2; return 2 ;;
  esac
  raw=$((10#$raw))
  if [ "$raw" -lt 1 ]; then echo "bad box cap: $raw" >&2; return 2; fi
  printf '%s' "$raw"
}

# One lock for a path: flock on the file where flock exists, the mkdir lock of
# devd-card-lock.sh (<path>.d) where it does not. The flock mode holds
# descriptor 8; a caller that starts a long-lived process must not pass it on.
devd_flock_take() { # <lock path>
  local path="$1"
  if [ -z "${DEVD_Q_MSG_NO_FLOCK:-}" ] && command -v flock >/dev/null 2>&1; then
    DEVD_BOX_LOCK_MODE=flock
    exec 8>"$path"
    flock -w 30 8 || { exec 8>&-; DEVD_BOX_LOCK_MODE=""; return 1; }
    return 0
  fi
  DEVD_BOX_LOCK_MODE="mkdir"
  mkdir -p "$path.d"
  devd_card_lock_acquire "$path.d" 30 || { DEVD_BOX_LOCK_MODE=""; return 1; }
}

devd_flock_release() {
  case "$DEVD_BOX_LOCK_MODE" in
    flock) exec 8>&- ;;
    mkdir) devd_card_lock_release ;;
  esac
  DEVD_BOX_LOCK_MODE=""
}

devd_box_lock() { devd_flock_take "$1/slots.lock"; }
devd_box_unlock() { devd_flock_release; }

# Takes a slot for session <name>, or prints `box full: <n>/<cap>: <sessions>`
# and returns 13. A bad cap returns 2. Any other failure returns 1.
devd_box_slot_take() { # <session name>
  local name="$1" dir cap f s p n sessions=""
  dir=$(devd_box_dir)
  cap=$(devd_box_cap) || return 2
  mkdir -p "$dir/slots" || return 1
  devd_box_lock "$dir" || { echo "box slot lock busy: $dir" >&2; return 1; }
  n=0
  for f in "$dir"/slots/*; do
    [ -f "$f" ] || continue
    s=$(sed -n 1p "$f" 2>/dev/null || true)
    p=$(sed -n 2p "$f" 2>/dev/null || true)
    if [ -n "$s" ] && tmux has-session -t "$s" 2>/dev/null; then
      :
    elif [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
      :
    else
      rm -f "${f:?}"
      continue
    fi
    n=$((n + 1))
    sessions="${sessions:+$sessions,}$s"
  done
  if [ "$n" -ge "$cap" ]; then
    devd_box_unlock
    echo "box full: $n/$cap: $sessions" >&2
    return 13
  fi
  # One file per launcher (name and pid): two launches of one session name hold
  # a slot each, and a launch that fails removes only its own.
  f="$dir/slots/$name.$$"
  if ! { printf '%s\n%s\n' "$name" "$$" > "$f.tmp.$$" && mv -f "$f.tmp.$$" "$f"; }; then
    rm -f "${f:?}.tmp.$$"
    devd_box_unlock
    return 1
  fi
  DEVD_BOX_SLOT_FILE="$f"
  devd_box_unlock
  return 0
}

devd_box_slot_drop() {
  if [ -n "$DEVD_BOX_SLOT_FILE" ]; then rm -f "${DEVD_BOX_SLOT_FILE:?}"; fi
  DEVD_BOX_SLOT_FILE=""
}
