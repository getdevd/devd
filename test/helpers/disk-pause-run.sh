#!/usr/bin/env bash
# Run of the HQ disk pause on a scratch tmpfs. Run it inside `unshare -rm` so the mount
# needs no root. It makes a devd home on a 1280 MiB tmpfs with a critical line of 1 GiB, makes a
# backup due, fills the mount to under the line, runs `devd tick` twice (both must pause and leave
# the store and the backup folder untouched), frees the space and runs a third tick.
# Usage: unshare -rm bash test/helpers/disk-pause-run.sh MOUNTDIR
# Prints key=value lines; exits 1 when a check fails.
set -eu
M=${1:?mount dir}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
H=$M/home
mount -t tmpfs -o size=1280m tmpfs "$M"
mkdir -p "$H/.devd"
cat >"$H/.devd/config.json" <<'J'
{"claude_model":"m","machines":{"hq":{"slots":1,"disk":{"critical_free_gib":1,"warning_free_gib":1}}},"projects":{"p1":{"repo":"/r/o/one"}}}
J
export HOME=$H
DB=$H/.devd/devd.db
LOG=$H/.devd/devd.log
BK=$H/.devd/backups
tick() { bun "$ROOT/src/cli/main.ts" tick; }
# The backup job compresses the new file in the background; wait until no plain file is left.
settle() { for _ in $(seq 100); do [ -z "$(find "$BK" -maxdepth 1 -name '*.db' 2>/dev/null)" ] && return; sleep 0.1; done; }
q() { bun -e 'import{Database}from"bun:sqlite";const d=new Database(process.argv[1],{readonly:true});console.log(Object.values(d.query(process.argv[2]).get()??{})[0])' "$@"; }
snap() { { sha256sum "$DB"; find "$BK" -type f -printf "%f %s\n"; sha256sum "$BK"/*; } 2>&1 | sha256sum; }
# A first tick makes the store; the backup is due again once the store has no `db-safety.ran`.
tick >/dev/null
settle
bun -e 'import{Database}from"bun:sqlite";new Database(process.argv[1]).run("DELETE FROM events WHERE kind = ?", ["db-safety.ran"])' "$DB"
rm -rf "${BK:?}"
mkdir -p "$BK"
fallocate -l 600M "$M/fill"
echo "free_after_fill=$(df -B1 --output=avail "$M" | tail -1)"
before=$(snap)
for i in 1 2; do
  n=$(grep -c tick_disk_pause "$LOG" || true)
  lines=$(wc -l <"$LOG")
  tick
  echo "pause_lines_pass_$i=$(($(grep -c tick_disk_pause "$LOG") - n)) log_lines_added_pass_$i=$(($(wc -l <"$LOG") - lines))"
  echo "untouched_pass_$i=$([ "$(snap)" = "$before" ] && echo yes || echo no)"
done
grep tick_disk_pause "$LOG" | tail -1 | sed 's/^/pause_line=/'
rm -f "${M:?}/fill"
runs=$(q "$DB" "SELECT count(*) FROM events WHERE kind = 'tick.run'")
tick
settle
echo "tick_run_added=$(($(q "$DB" "SELECT count(*) FROM events WHERE kind = 'tick.run'") - runs))"
echo "quick_check=$(q "$DB" 'PRAGMA quick_check')"
echo "backups=$(find "$BK" -type f | wc -l)"
for f in "$BK"/*.db.gz; do
  gzip -dc "$f" >"$M/unpacked.db"
  echo "integrity_check=$(q "$M/unpacked.db" 'PRAGMA integrity_check') file=$(basename "$f" .gz)"
done
