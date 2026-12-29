#!/usr/bin/env bash
# Proof run for the sshd test cleanup: gate runs of the sshd test file under load that the gate counts as its
# own. usage: sshd-load-proof.sh <out-dir> [runs]   (run from the repository root)
# The busy loops are children of this script, and this script is the measured process
# (DEVD_VERIFY_PID), so admission does not refuse the run. Per run, <out-dir>/run-N.txt holds
# the gate output, the admission lines, the loop count, the load averages at start and end,
# the sshd test counts and the devd-sshd-* directories left in the run root.
set -u
out=${1:?out dir}
runs=${2:-3}
mkdir -p "$out"
cores=$(nproc)
export DEVD_VERIFY_PID=$$
for tool in /usr/sbin/sshd /usr/bin/ssh /usr/bin/ssh-keygen; do
  [[ -x $tool ]] || { echo "missing $tool" >&2; exit 2; }
done
loops=()
stop_loops() {
  for p in "${loops[@]:-}"; do [[ -n $p ]] && kill "$p" 2>/dev/null; done
  wait 2>/dev/null
  loops=()
}
trap stop_loops EXIT
for n in $(seq 1 "$runs"); do
  rec=$out/run-$n.txt
  : >"$rec"
  for _ in $(seq 1 "$cores"); do
    (while :; do :; done) &
    loops+=("$!")
  done
  # The 1-minute load average needs time to climb to the core count.
  for _ in $(seq 1 300); do
    awk -v c="$cores" '{exit !($1 >= c)}' /proc/loadavg && break
    sleep 2
  done
  load_start=$(cut -d' ' -f1 /proc/loadavg)
  DEVD_TEST_LOAD_FILE=$out/load-$n.tsv bash scripts/test-run.sh test/integration/remote/transport-sshd.test.ts >"$out/gate-$n.log" 2>&1
  status=$?
  load_end=$(cut -d' ' -f1 /proc/loadavg)
  stop_loops
  {
    echo "gate exit: $status"
    echo "busy loops: $cores (cores: $cores)"
    echo "load average start: $load_start, end: $load_end"
    echo "-- admission and load lines"
    grep -iE "admit|admission|host loaded|foreign|load" "$out/gate-$n.log" | head -20
    cat "$out/load-$n.tsv" 2>/dev/null
    echo "-- sshd test"
    grep -E "^ *[0-9]+ (pass|fail|skip)$|^Ran " "$out/gate-$n.log"
    grep -E "transport-sshd.*(pass|fail)" "$out/gate-$n.log" | head -3
    echo "-- leftover devd-sshd-* in /tmp and /dev/shm"
    ls -d /tmp/devd-sshd-* /dev/shm/*/devd-sshd-* 2>/dev/null || echo none
    grep -iE "leak" "$out/gate-$n.log" | head -5
  } >"$rec"
done
