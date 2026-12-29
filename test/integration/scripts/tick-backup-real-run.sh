#!/usr/bin/env bash
# Real run of `devd tick` on an isolated home without the seeded db-safety event.
# Usage: tick-backup-real-run.sh <dir> <n>
# <dir>/real/home/.devd/config.json is the isolated config. Run it from the repo root.
# It prints the backup entries and distinct times right after the tick and after the
# compress job ends, and the number of db-safety.ran events.
set -u
dir=$1
n=$2
home=$dir/real/h$n
mkdir -p "$home/.devd"
cp "$dir/real/home/.devd/config.json" "$home/.devd/"
DEVD_HOME=$home/.devd DEVD_TEST_KEY_ONE=x bun src/cli/main.ts tick >"$home/out" 2>&1
code=$?
backups=$home/.devd/backups
names() { find "$backups" -maxdepth 1 -name 'devd-*' -printf '%f ' | tr ' ' '\n' | sort | tr '\n' ' '; }
times() { printf '%s\n' "$1" | tr ' ' '\n' | sed -n 's/^devd-\([0-9]*T[0-9]*Z\)\.db.*/\1/p' | sort -u | wc -l; }
now=$(names)
# Wait, with a deadline, until the compress job has ended: only the .gz file is left.
for _ in $(seq 1 60); do
  later=$(names)
  [[ $later =~ ^devd-[0-9T]+Z\.db\.gz\ $ ]] && break
  sleep 0.5
done
events=$(sqlite3 "$home/.devd/devd.db" "select count(*) from events where kind='db-safety.ran'" 2>/dev/null || echo "?")
echo "run$n tick_exit=$code entries_now=$(printf '%s\n' "$now" | wc -w) times_now=$(times "$now") files_now=[$now] files_later=[$later] times_later=$(times "$later") events=$events"
# The tick exit is 1 when the fake tracker key is refused; the backup step does not need it.
[[ $(times "$later") == 1 && $events == 1 && $later =~ ^devd-[0-9T]+Z\.db\.gz\ $ ]] || {
  echo "run$n FAILED: expected one .gz backup and one db-safety.ran event" >&2
  exit 1
}
