#!/usr/bin/env bash
# The test gate (`bun run test:gate`). Plain `bun test` is a low-level command, not
# the gate. Works on macOS (bash 3.2; perl for setsid and millisecond time) and Linux.
#
# With no file, every unit and integration test runs. --all means the same.
# usage: scripts/test-run.sh [--all] [--randomize] [--rerun-each=N] [file...]
#        scripts/test-run.sh --measure=N [file...]
#
# With no file: the unit tier in one bun process (four files at a time)
#   bun test --preload ./test/unit/guard.ts --timeout 10000 --parallel=4 --no-isolate test/unit
# then the shared devd binary is built once (an old one at its path is deleted first; a failed
# build stops the gate before any integration file), then each integration file in its own
# bun process, one per core at a time on 8 cores or more, else half (at
# least one; DEVD_TEST_RUN_FILE_JOBS overrides it); a slot takes the next file as soon as its
# own file ends; the output of a file is printed whole when it ends
#   bun test --timeout 60000 <file>
# With files: each file goes to the tier that owns it (by directory), a tier with no
# file is skipped, and the tier-budget and inventory checks are not applied.
# --randomize and --rerun-each are passed to every bun process; --rerun-each=N
# multiplies each budget by N.
# The paired --systemd-only and --without-systemd runs validate the full inventory
# before selecting tests. Neither partition writes a full gate-pass stamp.
#
# --shard=K/N runs every Nth integration file of the full inventory, from the Kth, and no unit
# tier (K from 1 to N). It writes no gate stamp.
#
# --measure=N runs the unit tier and each integration file N times, one at a time, on
# an admitted host, under the same supervision but without budgets (60 s cap a run),
# and prints each file's times, its p95 and the budget the manifest should hold: twice
# the p95, rounded up to 0.5 s. The table is also written to measure.tsv. Nothing
# passes or fails on time; a failing run fails the measurement.
#
# Budgets: the unit tier 15 s; the integration tier 130 s in all; the whole gate 400 s
# (18 and 156 s for the tiers on a machine with 4 cores or fewer; hard ceiling 600 s).
# These three are soft targets, and so is the budget of each integration file in
# test/integration/manifest.json: a run that passes one and still ends before the ceiling
# passes, and the overrun is reported (see "Overruns"). The gate has a hard ceiling at
# 600 s. Every bun process runs in its own session under a wall-clock supervisor
# here (independent of bun's per-test timeouts) that kills its process group at its
# deadline: a file or the unit tier at the time left to the ceiling. A file is killed
# only at the ceiling. In a run with named files there is no ceiling, so a file's budget
# is its kill limit and a file past it fails.
# The gate itself stops at the ceiling (termination, survivor sweep, report), so it
# never passes the 600 s ceiling. A file or unit tier killed at its deadline and the
# ceiling itself fail the gate.
#
# Overruns: a soft target that was passed is printed in the report as
#   over budget: <name> <seconds> s (target <budget> s)
# with <name> unit-tier, integration-tier, total or the path of an integration file that
# exited 0 past its budget, and does not fail the run. When
# DEVD_TEST_OVERRUN_FILE is set, the file is made empty at the start of an unselected or
# selected run (not --measure) and gets one "name<TAB>seconds<TAB>budget" line for each
# overrun, so a later step can read it. A named-file run enforces no soft target.
#
# Admission: the time limits hold only on a host that is not loaded by others. One metric
# decides both admission and the end verdict: foreign busy cores, the CPU the host kept
# busy (/proc/stat) less the CPU of the verify process tree, over a window, divided by the
# window length. The own tree is the verify process (DEVD_VERIFY_PID, else this script)
# and every live descendant: the sum of utime, stime, cutime and cstime in
# /proc/<pid>/stat, each interval once (a live process's cutime and cstime hold only dead,
# waited-for descendants). A process reparented to init leaves the tree and counts as
# foreign. Everything else (an agent, tmux) is real contention and counts as foreign.
# Admission samples a 10 s window and admits at foreign busy <= half the cores; else it
# waits 5 s after the sample (a sample starts every 15 s), 2 tries (25 s), then exit 3.
# Where /proc/stat cannot be read (macOS) the load-average rule applies: the 1-minute load
# per core at most 1.0, 2 tries 5 s apart. The report says "load-average rule".
#
# Temp location: with TMPDIR unset and a usable /dev/shm, the run lives in a fresh
# directory there (see shm_tmp below); otherwise in $TMPDIR, or /tmp.
#
# Cleanliness: TMPDIR points to a fresh run root, and every child gets
# DEVD_TEST_RUN=<marker>-s<slot>-, the slot of its run. The spawn helper records each child's pid (its own session
# and process group) in DEVD_TEST_RUN_PIDS. After each bun process, a process that
# carries the marker or is in a recorded process group is a survivor: it is killed and
# fails the gate. Any entry left in the run root fails the gate and is removed.
#
# Machine lock: one gate run at a time per machine and account. Before admission the
# script opens ${DEVD_GATE_LOCK:-$HOME/.devd/locks/gate.lock} on file descriptor 9 and
# takes flock on it, and holds it to the end. It waits at most DEVD_TEST_RUN_LOCK_WAIT
# seconds (default 600) and prints "gate: waiting for the gate lock held by <holder>"
# once; on timeout it prints "inconclusive: the gate lock is busy" and exits 3. The
# holder record is one line, "pid=<pid> card=<DEVD_CARD or -> started=<epoch>", written
# into the lock file after the lock is taken. Descriptor 9 stays in this script: every
# child is started with 9>&-, and the watchdogs are stopped on every normal exit, so no
# child keeps the lock. The kernel frees the lock when the script dies, so a killed run
# leaves no stale lock. If the script itself gets SIGKILL, the lock is free at once and
# the test processes it started may run on until their own wall-clock supervisors stop
# them at their deadlines (at most the 170 s ceiling). This is accepted. The lock is per
# account (it lives under $HOME). No environment flag skips it, and no entry point runs
# this script from inside another run of it.
# Hold cap: a watchdog in its own session, started when the lock is taken, acts after
# DEVD_TEST_RUN_LOCK_HOLD seconds (default the ceiling plus 120; none with --measure). It sends KILL to
# each recorded process group and waits until none has a live process (at most
# DEVD_TEST_RUN_CLEANUP_WAIT seconds, default 10, repeating for groups recorded
# meanwhile), then sends KILL to this script, which frees the lock. If a group stays
# alive it prints "gate: cleanup stalled, process groups <list> still alive" and kills
# the script anyway.
#
# A file killed at its deadline gives no assertion evidence, so a run that fails only by
# such a kill is classified by the foreign load over the whole test phase.
#
# Exit: 0 pass; 1 fail; 2 usage; 3 inconclusive, rerun (never a pass): the host stayed
# loaded, the gate lock stayed busy, or a run that failed only by a file killed at its
# deadline (or the ceiling) had foreign busy cores above half the cores over the whole
# test phase. A deadline kill under lower foreign load is exit 1, a failed test is exit 1
# at any load, and a budget overrun with no kill is never reclassified. Without /proc/stat
# the load-average rule stays as it was: a run that failed only by a killed file or a
# budget overrun is exit 3 when the 1-minute load at admission or at the end is above
# half the cores.
#
# DEVD_TEST_RUN_JOBS: a positive integer, the cap on concurrent tests inside each bun
# process (bun --max-concurrency). Unset or empty: one test per unit worker,
# and bun's default for integration files. Anything else: exit 2.
# With DEVD_TEST_LOAD_FILE set, the load figures are also written there as key<TAB>value.
#
# Reports (in <git dir>/devd-test-run/, never tracked; the unit report is also copied to
# .devd/junit.xml in the work tree, the repo config's test_report): unit.junit.xml (the unit
# tier's JUnit report) and integration.tsv (file, seconds, budget, verdict); with
# --measure, measure.tsv.
#
# Seams, for this script's own test:
#   DEVD_TEST_RUN_BUN         the bun command for the test runs (default: bun)
#   DEVD_TEST_RUN_BINARY      the path the devd binary is built at (default: <cache>/devd); the
#                             gate hands it to every bun process as DEVD_TEST_BINARY
#   DEVD_TEST_RUN_BUILD_CMD   a command that takes the output path and builds the shared devd
#                             binary there (default: scripts/build-binary.sh, run with
#                             DEVD_TEST_RUN_BUILD_BUN, else DEVD_TEST_RUN_BUN, as its bun)
#   DEVD_TEST_RUN_NO_BUILD_CACHE=1 builds the binary on every run (default: a binary built from
#                             the same inputs is copied from the cache in the git directory)
#   DEVD_TEST_RUN_REPORTS     report directory for the outer verifier run
#   DEVD_BUILD_LOG           a file that scripts/build-binary.sh appends a line to per call
#   DEVD_TEST_RUN_LOAD        the 1-minute load average (default: the host's)
#   DEVD_TEST_RUN_LOAD_CMD    a command that prints the 1-minute load each time it runs
#                             (read before DEVD_TEST_RUN_LOAD; no output: no reading)
#   DEVD_TEST_RUN_CORES       the number of cores (default: the host's)
#   DEVD_TEST_RUN_FILE_JOBS   how many integration files run at once (default: one per core on 8
#                             cores or more, else half; at most the memory limit in GiB divided
#                             by WORKER_GIB; at least one). An explicit value is used as given.
#                             `devd verify` refuses a value that is not a positive integer.
#   DEVD_TEST_RUN_MEMORY_GIB  the memory limit in GiB (default: the smallest memory.max from the
#                             cgroup of this process up to the root; max or unreadable: none)
#   DEVD_TEST_RUN_CGROUP_ROOT the cgroup v2 mount (default: /sys/fs/cgroup)
#   DEVD_TEST_RUN_PROC_CGROUP the file that names the cgroup of this process (default:
#                             /proc/self/cgroup)
#   DEVD_TEST_RUN_LIMITS_CMD  a command that takes the cores and prints NAME=value limit lines
#                             (default: bun scripts/gate-limits.ts, which reads verify.gate)
#   DEVD_TEST_RUN_SNAP_CMD    a command that prints a CPU snapshot: the first line of
#                             /proc/stat, then one /proc/<pid>/stat line for each process
#                             (default: read from /proc; no output: /proc is unreadable)
#   DEVD_TEST_RUN_ADMIT_WINDOW seconds of the widened and retry admission sample (default: 10)
#   DEVD_TEST_RUN_ADMIT_SHORT seconds of the first sample, widened when foreign load is near the limit (default: 2)
#   DEVD_TEST_RUN_ADMIT_CLOCK like DEVD_TEST_RUN_CLOCK, but read only for the admission
#                             schedule; DEVD_TEST_RUN_SLEEP is the matching wait
#   DEVD_TEST_RUN_SLEEP       a command that waits the seconds it is given (default: sleep)
#   DEVD_TEST_RUN_PRESSURE_FILE the CPU pressure file (default: /proc/pressure/cpu)
#   DEVD_TEST_RUN_LOCK_WAIT, DEVD_TEST_RUN_LOCK_HOLD, DEVD_TEST_RUN_CLEANUP_WAIT,
#   DEVD_GATE_LOCK            see "Machine lock"
#   DEVD_TEST_RUN_GROUP_ALIVE a command that takes a process group id and succeeds while
#                             the group has a live process (default: ps)
#   DEVD_TEST_RUN_PS          a command that lists "pid command-and-environment" lines
#                             (default: /proc on Linux, ps -E on macOS)
#   DEVD_TEST_RUN_ADMIT_WAIT  seconds to wait after a refused admission sample (default:
#                             5, also under the load-average rule)
#   DEVD_TEST_RUN_CLOCK       a command that prints the time in milliseconds, read for
#                             every elapsed time and deadline (default: the monotonic
#                             clock, CLOCK_MONOTONIC: it never steps with the wall clock)
#   DEVD_TEST_RUN_HOLD_CLOCK  a command that prints the seconds since the lock was taken, as
#                             the hold cap's watchdog counts them (default: the shell's own
#                             count). The cap and the cleanup wait pass when it says so.
#   DEVD_TEST_RUN_WATCHDOG_S  real seconds until the ceiling's watchdog stops the run (default: the ceiling).
#                             A test with a fake clock sets it far above the real time the test needs.
#   DEVD_TEST_RUN_WATCHDOG_CMD  a command that replaces the ceiling's real timer: it runs with the
#                             gate's pid as its argument and returns when the ceiling is due; the gate is
#                             then stopped. A test uses it to decide when the ceiling falls due.
#   DEVD_TEST_RUN_HOLD_STEP   seconds between the watchdog's looks at that count (default: 1)
#
# Test hook, for this script's own test: with DEVD_TEST_RUN_LIB=1 the script defines its
# state directory, functions and traps, then returns before it reads arguments, takes the
# lock or starts a watchdog or timer, so a test can source it. It is not a user option.
#
# Test files: one predicate, lint/test-tiers.ts (*.test.ts, *_test.ts, *.spec.ts,
# *_spec.ts), lists the files of the full gate and of a directory operand; bun is given
# the files themselves.
set -uo pipefail

UNIT_BUDGET_S=15
INTEGRATION_BUDGET_S=130
TOTAL_BUDGET_S=400
CEILING_S=600
ADMIT_TRIES=2
# Memory one integration file may need, in GiB. The default file count never goes above the
# memory limit divided by this.
WORKER_GIB=2

((TOTAL_BUDGET_S <= CEILING_S)) || {
  echo "test-run.sh: the total limit passes the ceiling" >&2
  exit 2
}

((UNIT_BUDGET_S + INTEGRATION_BUDGET_S <= TOTAL_BUDGET_S)) || {
  echo "test-run.sh: the unit and integration budgets pass the total limit" >&2
  exit 2
}

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root" || exit 2

# An unknown option is rejected before any slow start (the stamp, the cores, the limits command).
if [[ ${DEVD_TEST_RUN_LIB:-} != 1 ]]; then
  for arg in "$@"; do
    case $arg in
      --|--all|--randomize|--measure=*|--rerun-each=*|--systemd-only|--without-systemd|--shard=*) ;;
      -*)
        printf 'test-run.sh: unknown option: %s\n' "$arg" >&2
        exit 2
        ;;
    esac
  done
fi

# A full run (no file operand, no --measure) deletes the old gate-pass stamp before anything
# else can fail, and records the start state; a pass writes a new stamp at the end.
stamp=0
if [[ ${DEVD_TEST_RUN_LIB:-} != 1 && -f scripts/gate-stamp.ts ]]; then
  stamp=1
  for arg in "$@"; do
    case $arg in -*) ;; *) stamp=0 ;; esac
    case $arg in --measure=*|--systemd-only|--without-systemd|--shard=*) stamp=0 ;; esac
  done
  if ((stamp)); then bun scripts/gate-stamp.ts begin test 9>&- 2>/dev/null || stamp=0; fi
fi

test_bun=${DEVD_TEST_RUN_BUN:-bun}
export test_bun
admit_window=${DEVD_TEST_RUN_ADMIT_WINDOW:-10}
# The first sample is short; it widens to admit_window only when the foreign load is near the limit.
admit_short=${DEVD_TEST_RUN_ADMIT_SHORT:-2}
((admit_short > admit_window)) && admit_short=$admit_window
jobs=${DEVD_TEST_RUN_JOBS:-}

die_usage() {
  printf 'test-run.sh: %s\n' "$*" >&2
  exit 2
}

now_ms() {
  if [[ -n ${DEVD_TEST_RUN_CLOCK:-} ]]; then
    $DEVD_TEST_RUN_CLOCK 9>&-
  else
    perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC \
      -e 'printf "%d\n", clock_gettime(CLOCK_MONOTONIC) * 1000' 9>&-
  fi
}

# nap <seconds>: a short wait an INT or TERM trap can cut short. A foreground sleep
# is not: bash runs the trap only after the sleep ends, and not at all when the signal
# reached bash alone. `wait` returns at once on a trapped signal.
nap() {
  sleep "$1" 9>&- &
  wait "$!"
}

# test_files <dir...>: the test files under the dirs, by the one predicate.
test_files() {
  bun lint/test-tiers.ts --list "$@"
}

secs() {
  awk -v ms="$1" 'BEGIN {printf "%.1f", ms / 1000}'
}

read_cores() {
  if [[ -n ${DEVD_TEST_RUN_CORES:-} ]]; then
    printf '%s\n' "$DEVD_TEST_RUN_CORES"
  else
    getconf _NPROCESSORS_ONLN 2>/dev/null 9>&- || sysctl -n hw.ncpu 9>&-
  fi
}
cores=$(read_cores)

# default_file_jobs <cores>: how many integration files run at once in a full gate. One per
# core on a machine with 8 cores or more: measured on 8 cores, the tier took 247 s with a
# wait for the oldest file, 138 s at 6 slots and 125 s at 8. Half the cores below that,
# where the host is shared with agents. At least one.
default_file_jobs() {
  local n=$1 jobs
  if ((n >= 8)); then jobs=$n; else jobs=$((n / 2)); fi
  ((jobs >= 1)) || jobs=1
  printf '%s\n' "$jobs"
}

# read_limit_gib: the memory limit in whole GiB, or "none". DEVD_TEST_RUN_MEMORY_GIB wins.
# Else the smallest memory.max from the cgroup of this process up to the root; "max" and an
# unreadable file mean no limit at that level.
read_limit_gib() {
  if [[ -n ${DEVD_TEST_RUN_MEMORY_GIB:-} ]]; then
    printf '%s\n' "$DEVD_TEST_RUN_MEMORY_GIB"
    return
  fi
  local root=${DEVD_TEST_RUN_CGROUP_ROOT:-/sys/fs/cgroup}
  local path min="" dir val line
  line=$(sed -n 's/^0:://p' "${DEVD_TEST_RUN_PROC_CGROUP:-/proc/self/cgroup}" 2>/dev/null | head -n 1)
  path=${line:-/}
  dir=$path
  while :; do
    val=$(cat "$root${dir%/}/memory.max" 2>/dev/null)
    if [[ $val =~ ^[0-9]+$ ]] && { [[ -z $min ]] || ((val < min)); }; then min=$val; fi
    [[ $dir == / || -z $dir ]] && break
    dir=${dir%/*}
    [[ -n $dir ]] || dir=/
  done
  if [[ -z $min ]]; then printf 'none\n'; else printf '%s\n' $((min / 1073741824)); fi
}

# Limits by machine class: 4 cores or fewer get the 8-core unit and integration targets times 1.2. The total target (400 s) is soft and only reports; the ceiling (600 s) is the hard limit that kills a run.
# The per-file budgets in the manifest already hold the 4-core measurement.
if ((cores <= 4)); then
  UNIT_BUDGET_S=18
  INTEGRATION_BUDGET_S=156
fi

# The repo config can set the limits (verify.gate). The helper prints NAME=value lines, or
# nothing for the built-in limits. Its output is read, never evaluated: only the four
# names with digits are taken. Any failure of the helper stops the run before any test.
limits_out=$(${DEVD_TEST_RUN_LIMITS_CMD:-bun scripts/gate-limits.ts} "$cores" 2>&1 9>&-)
limits_rc=$?
if ((limits_rc != 0)); then
  printf 'test-run.sh: the gate limits command failed (exit %s): %s\n' "$limits_rc" "$limits_out" >&2
  exit 2
fi
limits_set=0
while IFS='=' read -r limit_name limit_value; do
  [[ $limit_value =~ ^[0-9]+$ ]] || continue
  case $limit_name in
    UNIT_BUDGET_S) UNIT_BUDGET_S=$((10#$limit_value)) ;;
    INTEGRATION_BUDGET_S) INTEGRATION_BUDGET_S=$((10#$limit_value)) ;;
    TOTAL_BUDGET_S) TOTAL_BUDGET_S=$((10#$limit_value)) ;;
    CEILING_S) CEILING_S=$((10#$limit_value)) ;;
    *) continue ;;
  esac
  limits_set=1
done <<<"$limits_out"
if ((limits_set == 1)); then
  ((TOTAL_BUDGET_S <= CEILING_S)) || die_usage "the total limit passes the ceiling"
  ((UNIT_BUDGET_S + INTEGRATION_BUDGET_S <= TOTAL_BUDGET_S)) ||
    die_usage "the unit and integration budgets pass the total limit"
fi

# Test hook: skips the arguments, the lock, the admission and the runs (see the header).
lib=0
[[ ${DEVD_TEST_RUN_LIB:-} == 1 ]] && lib=1
# --- arguments ---------------------------------------------------------------------
rerun=1
measure=0
bun_opts=()
if [[ -n $jobs ]]; then
  [[ $jobs =~ ^[1-9][0-9]*$ ]] || die_usage "DEVD_TEST_RUN_JOBS: not a positive integer: $jobs"
  bun_opts+=("--max-concurrency=$jobs")
fi
unit_files=()
integration_files=()
selected=0
all_flag=0
partition=""
shard=""
# The unit tier's bun arguments (in unit_cmd), for the --measure run and the main run alike.
# Four files at a time, whatever the core count.
unit_command() {
  local unit_cap=()
  [[ -n $jobs ]] || unit_cap=(--max-concurrency=1)
  unit_cmd=(test --preload ./test/unit/guard.ts --timeout 10000 --parallel=4 --no-isolate
    "${unit_cap[@]+"${unit_cap[@]}"}" "${bun_opts[@]+"${bun_opts[@]}"}" --reporter=junit --reporter-outfile="$unit_report"
    "${unit_files[@]}")
}
# slowest_first: the file names on stdin, sorted by the p95 of test/integration/budgets-4core.json,
# the largest first. A file that is not in the table goes first; ties and a missing table keep
# the order given. Only a full run sorts: a run of selected files keeps the order it was given.
slowest_first() {
  local table="$root/test/integration/budgets-4core.json" lines
  lines=$(cat)
  [[ -n $lines ]] || return 0
  if [[ ! -r $table ]]; then printf '%s\n' "$lines"; return; fi
  printf '%s\n' "$lines" | awk -v table="$table" '
    BEGIN {
      while ((getline line < table) > 0) {
        if (match(line, /^  "[^"]+": \{/)) { name = substr(line, 4, RLENGTH - 7) }
        else if (match(line, /"p95_ms": *[0-9]+/)) { split(substr(line, RSTART, RLENGTH), kv, ":"); p95[name] = kv[2] + 0 }
      }
    }
    {
      rel = $0; sub(/^(\.\/)?test\/integration\//, "", rel)
      key = (rel in p95) ? p95[rel] : 1e12
      printf "%.0f\t%d\t%s\n", key, NR, $0
    }' | sort -t$'\t' -k1,1nr -k2,2n | cut -f3-
}
if ((!lib)); then
  for arg in "$@"; do
    case $arg in
      --) ;;
      --all) all_flag=1 ;;
      --randomize) bun_opts+=("$arg") ;;
      --systemd-only|--without-systemd)
        [[ -z $partition ]] || die_usage "choose one systemd test partition"
        partition=$arg
        ;;
      --shard=*)
        [[ -z $shard ]] || die_usage "choose one shard"
        shard=${arg#--shard=}
        bun scripts/shard.ts "$shard" </dev/null >/dev/null 2>&1 || die_usage "not a shard K/N with K from 1 to N: $arg"
        ;;
      --measure=*)
        measure=${arg#--measure=}
        [[ $measure =~ ^[1-9][0-9]*$ ]] || die_usage "not a count: $arg"
        ;;
      --rerun-each=*)
        rerun=${arg#--rerun-each=}
        [[ $rerun =~ ^[1-9][0-9]*$ ]] || die_usage "not a count: $arg"
        bun_opts+=("$arg")
        ;;
      -*) die_usage "unknown option: $arg" ;;
      *)
        selected=1
        [[ -e $arg ]] || die_usage "no such file or directory: $arg"
        while IFS= read -r f; do
          f=${f#./}
          case $f in
            test/unit/*) unit_files+=("$f") ;;
            test/integration/*) integration_files+=("$f") ;;
            *) die_usage "$f is in neither test/unit nor test/integration" ;;
          esac
        done < <(if [[ -d $arg ]]; then test_files "$arg"; else printf '%s\n' "$arg"; fi)
        ;;
    esac
  done

  if ((all_flag && selected)); then die_usage "--all cannot be combined with file selection"; fi
  if [[ -n $partition ]] && ((selected || measure)); then
    die_usage "a systemd test partition cannot be combined with files or measurement"
  fi
  if [[ -n $shard ]] && { ((selected || measure)) || [[ -n $partition ]]; }; then
    die_usage "a shard cannot be combined with files, measurement or a systemd partition"
  fi
  if ((!selected)); then
    printf '== inventory ==\n'
    bun lint/test-tiers.ts "$root" || exit 1
    if [[ $partition != --systemd-only && -z $shard ]]; then
      while IFS= read -r f; do unit_files+=("$f"); done < <(test_files test/unit)
    fi
    systemd_files=0
    while IFS= read -r f; do
      case $f in
        test/integration/cli/resume-no-engineers-machine.test.ts|test/integration/sessions/done-unit-cleanup.test.ts)
          systemd_files=$((systemd_files + 1))
          [[ $partition != --without-systemd ]] || continue
          ;;
        *) [[ $partition != --systemd-only ]] || continue ;;
      esac
      integration_files+=("$f")
    done < <(slowest_first < <(test_files test/integration))
    if [[ -n $partition && $systemd_files != 2 ]]; then
      die_usage "both required systemd test files must be present"
    fi
    if [[ -n $shard ]]; then
      # Part K of N: every Nth file of the inventory, from the Kth.
      shard_files=()
      while IFS= read -r f; do shard_files+=("$f"); done < <(printf '%s\n' "${integration_files[@]}" | bun scripts/shard.ts "$shard")
      integration_files=("${shard_files[@]}")
      printf 'shard %s of %s: %s integration files\n' "${shard%/*}" "${shard#*/}" "${#integration_files[@]}"
      # Test hook: print the files of the part and stop.
      if [[ ${DEVD_TEST_RUN_LIST:-} == 1 ]]; then
        printf '%s\n' "${integration_files[@]}"
        exit 0
      fi
    fi
  fi
fi

# --- state and the machine lock ------------------------------------------------------
# With no TMPDIR, the whole run (its state, its run root and every temp dir a test makes)
# lives in a fresh directory on /dev/shm, when that is a writable directory that allows
# running programs. The tests write a SQLite store and git objects by the hundred, and a
# disk sync of each costs more than half of the integration tier on a cloud disk. A
# TMPDIR set by the caller is kept as it is (but not the folder devd made for a session), and a host with no usable /dev/shm (macOS)
# uses /tmp as before. DEVD_TEST_RUN_SHM names the directory instead of /dev/shm (a test
# hook). The directory is removed when the script ends, however it ends but SIGKILL; the
# next run sweeps the one a killed run left (sweep_dead_shm).
shm_tmp=""
shm_base=${DEVD_TEST_RUN_SHM:-/dev/shm}
# A TMPDIR that devd made for a card session (a folder below <devd home>/tmp/session/) counts
# as unset, as in src/core/repo-command-env.ts: it is on the disk and not the caller's choice.
session_root=${DEVD_HOME:-${HOME:-}/.devd}/tmp/session
if [[ -n ${TMPDIR:-} && $session_root == /* && ${TMPDIR%/} == "${session_root%/}"/?* ]]; then
  unset TMPDIR
fi
if [[ -z ${TMPDIR:-} && -d $shm_base && -w $shm_base ]]; then
  shm_tmp=$(mktemp -d "${shm_base%/}/devd-test-tmp.XXXXXX" 9>&-) || shm_tmp=""
  if [[ -n $shm_tmp ]]; then
    printf '#!/bin/sh\nexit 0\n' >"$shm_tmp/probe" && chmod +x "$shm_tmp/probe"
    if "$shm_tmp/probe" 9>&-; then
      TMPDIR=$shm_tmp
      export TMPDIR
    else
      rm -rf -- "${shm_tmp:?}"
      shm_tmp=""
    fi
  fi
fi
system_tmp=${TMPDIR:-/tmp}
state=$(mktemp -d "${system_tmp%/}/devd-test-state.XXXXXX" 9>&-) || exit 2
# The running bun process's own record, "pid epoch-seconds", as the spawn helper's.
hold_wd=""
stop_hold() {
  if [[ -n $hold_wd ]]; then
    kill "$hold_wd" 2>/dev/null
    wait "$hold_wd" 2>/dev/null
  fi
  hold_wd=""
}
trap 'stop_hold; rm -rf -- "${state:?}" ${shm_tmp:+"$shm_tmp"}' EXIT

if ((!lib)); then
  command -v flock >/dev/null 2>&1 || die_usage "flock is needed for the gate lock"
fi
lock_file=${DEVD_GATE_LOCK:-$HOME/.devd/locks/gate.lock}
lock_wait=${DEVD_TEST_RUN_LOCK_WAIT:-600}
lock_hold=${DEVD_TEST_RUN_LOCK_HOLD:-$((CEILING_S + 120))}
cleanup_wait=${DEVD_TEST_RUN_CLEANUP_WAIT:-10}
# adm_now: the clock of the admission schedule (a test hook may replace it apart from the
# supervision clock, which always runs real time).
adm_now() {
  if [[ -n ${DEVD_TEST_RUN_ADMIT_CLOCK:-} ]]; then $DEVD_TEST_RUN_ADMIT_CLOCK 9>&-; else now_ms; fi
}
# sweep_dead_shm: with the lock taken, no other gate run of this account lives, so each
# devd-test- entry of the shm base that no live process uses was left by a run that died
# before its EXIT trap. An entry is kept when it is not owned by this user, is a symlink,
# is this run's own folder, or has a process with it as cwd, root or an open file (read
# from /proc). A host with no /proc removes nothing. One line is printed for each entry.
sweep_dead_shm() {
  local e links bytes why
  [[ -d $shm_base && -r /proc/self/cwd ]] || return 0
  links=$(mktemp "${state:?}/shm-links.XXXXXX" 9>&-) || return 0
  # find, not readlink: uutils readlink stops at the first path it cannot read.
  find /proc/[0-9]* -mindepth 1 -maxdepth 2 -type l \
    \( -name cwd -o -name root -o -path '*/fd/*' \) -printf '%l\n' >"$links" 2>/dev/null 9>&-
  for e in "${shm_base%/}"/devd-test-*; do
    [[ -e $e || -L $e ]] || continue
    bytes=$(du -sb -- "$e" 2>/dev/null 9>&- | cut -f1)
    bytes=${bytes:-0}
    why=""
    if [[ -L $e ]]; then
      why="a symlink"
    elif [[ ! -O $e ]]; then
      why="not owned by this user"
    elif [[ -n $shm_tmp && $e == "$shm_tmp" ]]; then
      why="this run's own folder"
    elif grep -qxF -e "$e" -e "$e (deleted)" "$links" 9>&- ||
      awk -v d="$e/" 'index($0, d) == 1 { f = 1; exit } END { exit !f }' "$links" 9>&-; then
      why="in use by a live process"
    fi
    if [[ -n $why ]]; then
      printf 'shm-sweep: kept %s (%s, %s bytes)\n' "$e" "$why" "$bytes"
    elif rm -rf -- "${e:?}" 9>&-; then
      printf 'shm-sweep: removed %s (left by a dead run, %s bytes)\n' "$e" "$bytes"
    else
      printf 'shm-sweep: kept %s (cannot remove, %s bytes)\n' "$e" "$bytes"
    fi
  done
  rm -f -- "${links:?}"
}

if ((!lib)); then
  admission_started=$(adm_now)
  [[ -z ${DEVD_TEST_ADMISSION_FILE:-} ]] || printf 'waiting\n' >"$DEVD_TEST_ADMISSION_FILE"
  mkdir -p "$(dirname "$lock_file" 9>&-)" || die_usage "cannot create the lock directory for $lock_file"
  exec 9>>"$lock_file" || die_usage "cannot open the lock file $lock_file"
  if ! flock -n 9; then
    holder=$(head -n 1 "$lock_file" 2>/dev/null)
    printf 'gate: waiting for the gate lock held by %s\n' "${holder:-<unknown>}"
    if ! flock -w "$lock_wait" 9; then
      printf 'inconclusive: the gate lock is busy\n'
      exit 3
    fi
  fi
  printf 'pid=%s card=%s started=%s\n' "$$" "${DEVD_CARD:--}" "$(date +%s 9>&-)" >"$lock_file"
  # Only a lock that excludes every other gate run makes the sweep safe: the default lock, or a
  # private lock with a private shm base. A private lock over the real /dev/shm sweeps nothing.
  if [[ -z ${DEVD_GATE_LOCK:-} || -n ${DEVD_TEST_RUN_SHM:-} ]]; then sweep_dead_shm; fi
fi

# The hold cap's watchdog: its own session, no descriptor 9.
hold_watchdog() {
  local script_pid=$1 hold=$2 wait_s=$3 step=${DEVD_TEST_RUN_HOLD_STEP:-1} sp g list alive_list deadline
  # The wait is in one-second steps: when the script has ended, this watchdog ends too
  # (a SIGKILLed script cannot stop it), so it never signals a pid the system reused.
  trap 'kill "$sp" 2>/dev/null; wait "$sp" 2>/dev/null; exit 0' TERM
  while (($(hold_now) < hold)); do
    sleep "$step" 9>&- &
    sp=$!
    wait "$sp" || exit 0
    kill -0 "$script_pid" 2>/dev/null || exit 0
  done
  trap - TERM
  # A run that starts after the groups are read below finds this file and does not run.
  : >"$state/capped"
  deadline=$(($(hold_now) + wait_s))
  while :; do
    list=$(cat "$state"/slot-*/pids "$state"/slot-*/leader 2>/dev/null | awk '$1 ~ /^[0-9]+$/ && $1 > 1 {print $1}' | sort -u)
    alive_list=""
    for g in $list; do
      [[ $g == "$$" ]] && continue
      kill -KILL -- "-$g" 2>/dev/null
      if group_alive "$g"; then alive_list="$alive_list $g"; fi
    done
    [[ -z $alive_list ]] && break
    if (($(hold_now) >= deadline)); then
      printf 'gate: cleanup stalled, process groups%s still alive\n' "$alive_list"
      break
    fi
    sleep 0.1 9>&-
  done
  kill -KILL "$script_pid" 2>/dev/null
}
# Seconds since the lock was taken, for the hold cap and the cleanup wait.
hold_now() {
  if [[ -n ${DEVD_TEST_RUN_HOLD_CLOCK:-} ]]; then
    $DEVD_TEST_RUN_HOLD_CLOCK
  else
    printf '%s\n' "$SECONDS"
  fi
}
group_alive() {
  if [[ -n ${DEVD_TEST_RUN_GROUP_ALIVE:-} ]]; then
    $DEVD_TEST_RUN_GROUP_ALIVE "$1"
  else
    ps -A -o pgid= -o stat= 2>/dev/null | awk -v g="$1" '$1 == g && $2 !~ /^Z/ {f = 1} END {exit !f}'
  fi
}
if ((measure == 0 && !lib)); then
  export -f hold_watchdog hold_now group_alive
  export state DEVD_TEST_RUN_GROUP_ALIVE DEVD_TEST_RUN_HOLD_CLOCK DEVD_TEST_RUN_HOLD_STEP
  perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' bash -c 'hold_watchdog "$@"' _ "$$" "$lock_hold" "$cleanup_wait" 9>&- &
  hold_wd=$!
fi

# --- admission (outside the timed run) ---------------------------------------------
read_load() {
  if [[ -n ${DEVD_TEST_RUN_LOAD_CMD:-} ]]; then
    sh -c "$DEVD_TEST_RUN_LOAD_CMD" 9>&- | head -n 1 9>&-
  elif [[ -n ${DEVD_TEST_RUN_LOAD:-} ]]; then
    printf '%s\n' "$DEVD_TEST_RUN_LOAD"
  elif [[ -r /proc/loadavg ]]; then
    cut -d' ' -f1 /proc/loadavg 9>&-
  else
    sysctl -n vm.loadavg 9>&- | awk '{print $2}' 9>&-
  fi
}
# snap: a CPU snapshot, the first line of /proc/stat and then each process's
# /proc/<pid>/stat line. No output: /proc cannot be read.
snap() {
  if [[ -n ${DEVD_TEST_RUN_SNAP_CMD:-} ]]; then
    sh -c "$DEVD_TEST_RUN_SNAP_CMD" 9>&-
  elif [[ -r /proc/stat ]]; then
    { head -n 1 /proc/stat; cat /proc/[0-9]*/stat; } 2>/dev/null 9>&-
  fi
}
# wait_s <seconds>: a wait the tests can replace with a fake clock.
wait_s() {
  if [[ -n ${DEVD_TEST_RUN_SLEEP:-} ]]; then $DEVD_TEST_RUN_SLEEP "$1" 9>&-; else sleep "$1" 9>&-; fi
}
own_root=${DEVD_VERIFY_PID:-$$}
# cpu_share <snapshot 1> <snapshot 2>: "foreign own busy" in cores over the window between
# them. The window is the CPU time the cores had in it (the cpu line's total over the core
# count), so no clock and no tick rate is needed. Prints nothing when either snapshot has
# no cpu line or the window is empty. The own tree is the live descendants of own_root
# (itself included) at each snapshot; each CPU interval is in one process's own time or
# in its parent's cutime and cstime, never both, and the difference is clamped at zero.
cpu_share() {
  awk -v root="$own_root" -v cores="$cores" '
    FNR == 1 { f++ }
    FNR == 1 {
      if ($1 != "cpu") bad = 1
      busy[f] = $2 + $3 + $4 + $7 + $8 + $9
      total[f] = busy[f] + $5 + $6
      next
    }
    {
      pid = $1 + 0
      line = $0
      if (!sub(/^[0-9]+ \(.*\) /, "", line)) next
      split(line, a, " ")
      n[f]++
      id[f, n[f]] = pid
      ppid[f, pid] = a[2] + 0
      cpu[f, pid] = a[12] + a[13] + a[14] + a[15]
    }
    END {
      if (bad || f != 2) exit
      for (k = 1; k <= 2; k++) {
        own[k] = 0
        mark[k, root + 0] = 1
        do {
          grew = 0
          for (i = 1; i <= n[k]; i++) {
            p = id[k, i]
            if (!mark[k, p] && mark[k, ppid[k, p]]) { mark[k, p] = 1; grew = 1 }
          }
        } while (grew)
        for (i = 1; i <= n[k]; i++) if (mark[k, id[k, i]]) own[k] += cpu[k, id[k, i]]
      }
      w = (total[2] - total[1]) / cores
      if (w <= 0) exit
      o = own[2] - own[1]; if (o < 0) o = 0
      b = busy[2] - busy[1]; if (b < 0) b = 0
      fo = b - o; if (fo < 0) fo = 0
      printf "%.3f %.3f %.3f\n", fo / w, o / w, b / w
    }' "$1" "$2" 2>/dev/null 9>&-
}
# over_half <cores busy>: succeeds when the figure is above half the cores.
over_half() {
  awk -v b="$1" -v c="$cores" 'BEGIN {exit !(b + 0 > c / 2)}'
}
# pressure: the "some" line of the CPU pressure file, or "unavailable".
pressure() {
  local f=${DEVD_TEST_RUN_PRESSURE_FILE:-/proc/pressure/cpu} line
  line=$(grep -m1 '^some' "$f" 2>/dev/null 9>&-) && [[ -n $line ]] && { printf '%s\n' "$line"; return; }
  echo unavailable
}
# write_load: the same figures as key<TAB>value lines in DEVD_TEST_LOAD_FILE, when it is set.
# Also written when admission refuses, so a failed gate says what the load was.
write_load() {
  [[ -n ${DEVD_TEST_LOAD_FILE:-} ]] || return 0
  local run_s=0.0
  [[ -n ${gate_started:-} ]] && run_s=$(secs "$(($(now_ms) - gate_started))")
  {
    printf 'rule\t%s\n' "$rule"
    printf 'gate_wait_s\t%s\n' "$(secs "$admission_ms")"
    printf 'run_s\t%s\n' "$run_s"
    printf 'cores\t%s\n' "$cores"
    printf 'load_start\t%s\n' "${load_start:-${load:-unavailable}}"
    printf 'load_end\t%s\n' "${load_end:-unavailable}"
    printf 'own_load\t%s\n' "${phase_own:-${own_admission:-unavailable}}"
    printf 'pressure_start\t%s\n' "${pressure_start:-$(pressure)}"
    printf 'pressure_end\t%s\n' "${pressure_end:-unavailable}"
    printf 'foreign_admission\t%s\n' "${foreign_admission:-unavailable}"
    printf 'foreign_test\t%s\n' "${phase_foreign:-unavailable}"
    printf 'cap\t%s\n' "${jobs:-unset}"
    if ((${integration_ran:-0} && !selected)) && [[ -s $integration_report ]]; then
      local top
      top=$(sort -t$'\t' -k2,2nr -s "$integration_report" 9>&- | head -n 5 | awk -F'\t' '{printf "%s%s=%s", (NR > 1 ? "," : ""), $1, $2}')
      [[ -n $top ]] && printf 'slowest\t%s\n' "$top"
    fi
  } >"$DEVD_TEST_LOAD_FILE" 2>/dev/null || true
}

load_start=""
load_end=""
pressure_start=""
pressure_end=""
phase_own=""
phase_foreign=""
own_admission=""
snap_dir="$state/snaps"
mkdir -p "$snap_dir"

if ((!lib)); then
  admitted=0
  rule="foreign busy cores"
  foreign_admission=""
  own_admission=""
  for ((try = 1; try <= ADMIT_TRIES; try++)); do
    sample_started=$(adm_now)
    if [[ $rule == "load-average rule" ]] || { snap >"$snap_dir/1"; [[ ! -s $snap_dir/1 ]]; }; then
      rule="load-average rule"
      load=$(read_load)
      if [[ -z $load ]] || awk -v l="$load" -v c="$cores" 'BEGIN {exit !(l / c <= 1.0)}'; then
        admitted=1
        break
      fi
      printf 'host loaded: load %s on %s cores (try %s of %s)\n' "$load" "$cores" "$try" "$ADMIT_TRIES"
      ((try < ADMIT_TRIES)) && wait_s "${DEVD_TEST_RUN_ADMIT_WAIT:-5}"
      continue
    fi
    printf 'admission: sample %s starts at %s s\n' "$try" "$(secs "$((sample_started - admission_started))")"
    window=$admit_window
    ((try == 1)) && window=$admit_short
    wait_s "$window"
    snap >"$snap_dir/2"
    share=$(cpu_share "$snap_dir/1" "$snap_dir/2")
    if ((window < admit_window)) && [[ -n $share ]]; then
      read -r near _ <<<"$share"
      if awk -v b="$near" -v c="$cores" 'BEGIN {exit !(b + 0 > c / 4)}'; then
        wait_s "$((admit_window - window))"
        snap >"$snap_dir/2"
        share=$(cpu_share "$snap_dir/1" "$snap_dir/2")
      fi
    fi
    if [[ -z $share ]]; then
      # The sample cannot be read: the load-average rule decides, from the next try.
      rule="load-average rule"
      try=$((try - 1))
      continue
    fi
    read -r foreign_admission own_admission _ <<<"$share"
    load=$(read_load)
    if ! over_half "$foreign_admission"; then
      admitted=1
      break
    fi
    printf 'host loaded: foreign busy %s of %s cores, own tree %s (limit %s) (try %s of %s)\n' \
      "$foreign_admission" "$cores" "$own_admission" "$(awk -v c="$cores" 'BEGIN {print c / 2}')" "$try" "$ADMIT_TRIES"
    ((try < ADMIT_TRIES)) && wait_s "${DEVD_TEST_RUN_ADMIT_WAIT:-5}"
  done
  admission_ms=$(($(adm_now) - admission_started))
  [[ -z ${DEVD_TEST_ADMISSION_FILE:-} ]] || printf 'done\t%s\n' "$admission_ms" >"$DEVD_TEST_ADMISSION_FILE"
  unset DEVD_TEST_ADMISSION_FILE
  if ((!admitted)); then
    if [[ $rule == "load-average rule" ]]; then
      printf 'test-run: inconclusive: the host stayed loaded (load %s on %s cores, load-average rule), refused within the 30 s bound; rerun\n' \
        "$load" "$cores"
    else
      printf 'test-run: inconclusive: the host stayed loaded (foreign busy %s of %s cores, %s s of admission), refused within the 30 s bound; rerun\n' \
        "$foreign_admission" "$cores" "$(secs "$admission_ms")"
    fi
    write_load
    exit 3
  fi
  printf 'host: load %s on %s cores, %s %s\n' "$load" "$cores" "$(uname -s 9>&-)" "$(uname -m 9>&-)"
  if [[ $rule == "load-average rule" ]]; then
    printf 'admission: load-average rule (/proc/stat is unreadable); load %s on %s cores\n' "$load" "$cores"
  else
    printf 'admission: foreign busy %s of %s cores, own tree %s, admitted on try %s after %s s\n' \
      "$foreign_admission" "$cores" "$own_admission" "$try" "$(secs "$admission_ms")"
  fi
fi

# --- the run -----------------------------------------------------------------------
run_root=$(mktemp -d "${system_tmp%/}/devd-test-run.XXXXXX" 9>&-) || exit 2
if ((lib)); then
  reports="$state/reports"
else
  reports=${DEVD_TEST_RUN_REPORTS:-$(git rev-parse --path-format=absolute --git-path devd-test-run 2>/dev/null 9>&- || echo "$state/reports")}
  unset DEVD_TEST_RUN_REPORTS
fi
mkdir -p "$reports"
# Each attempt writes its own reports under attempts/<id>/, so a retry never replaces the
# reports of a failed attempt. unit.junit.xml and integration.tsv in the reports dir are
# links to the newest attempt; only the link is replaced. Attempts are never deleted here.
mkdir -p "$reports/attempts"
attempt_dir=$(mktemp -d "$reports/attempts/$(date -u +%Y%m%dT%H%M%S 9>&-)-XXXXXX" 9>&-) || exit 2
attempt_id=${attempt_dir##*/}
unit_report="$attempt_dir/unit.junit.xml"
integration_report="$attempt_dir/integration.tsv"
ln -sfn "attempts/$attempt_id/unit.junit.xml" "$reports/unit.junit.xml"
ln -sfn "attempts/$attempt_id/integration.tsv" "$reports/integration.tsv"
marker="devd-test-$(od -An -tx1 -N8 /dev/urandom 9>&- | tr -d ' \n')"
# Shared by the run's bun processes (the compiled devd binary); removed at the end.
cache="$state/cache"
mkdir -p "$cache"
# The one devd binary of the run: the gate builds it here before the integration tier and
# hands this path to every bun process as DEVD_TEST_BINARY. Nothing else builds it.
bin_path=${DEVD_TEST_RUN_BINARY:-$cache/devd}
# The built binary is also the last entry of PATH for every file, so a machine with no installed
# devd still has one, and an installed devd keeps its own. The folder holds a link named devd.
bin_dir="$state/bin"
mkdir -p "$bin_dir" && ln -sf "$bin_path" "$bin_dir/devd"

failures=()
# One "file: why" line for each integration file that failed: the first failing test name
# from the file's output, or a reason word (timeout, crash, setup) when it has no name.
whys=()
# Output tails of the files that failed with no failing test named, one block each.
tails=()
# How many of the failures are only a killed file or the ceiling.
soft=0
# How many files (or tiers) were killed at their deadline, or the gate at its ceiling.
killed_n=0
fail_soft() {
  failures+=("$1")
  soft=$((soft + 1))
}
# Soft targets that were passed, as "name<TAB>seconds<TAB>budget" lines. They do not fail.
overruns=()
overrun() {
  overruns+=("$(printf '%s\t%s\t%s' "$1" "$(secs "$2")" "$3")")
}
survivors=0

# marker_pids [slot]: the pids that carry the gate's marker; with a slot, only those that
# carry that slot's own marker.
marker_pids() {
  local needle="DEVD_TEST_RUN=$marker"
  [[ -n ${1:-} ]] && needle="DEVD_TEST_RUN=$marker-s$1-"
  if [[ -n ${DEVD_TEST_RUN_PS:-} ]]; then
    $DEVD_TEST_RUN_PS 2>/dev/null | grep -F "$needle" | awk '{print $1}'
  elif [[ -d /proc/self ]]; then
    grep -l -s -a "$needle" /proc/[0-9]*/environ 2>/dev/null |
      sed -e 's#^/proc/##' -e 's#/environ$##'
  else
    # macOS: ps -E appends each process's environment to its command line.
    # shellcheck disable=SC2009 # pgrep matches the command, never the environment
    ps -axwwE -o pid= -o command= 2>/dev/null | grep -F "$needle" |
      grep -v -F 'grep -F' | awk '{print $1}'
  fi
}

# group_pids <record file...>: every process in a recorded process group. A record is
# "pgid epoch-seconds": the group's leader and when it started. Before a group is
# trusted, its leader's identity is checked: if a process with that pid is alive, it
# must have started within 2 s of the record, or the pid was reused and the group is
# left alone. A group whose leader is gone cannot have been reused while it has
# members, so its members are the run's.
group_pids() {
  local records
  records=$(cat "$@" 2>/dev/null 9>&-)
  [[ -n $records ]] || return 0
  ps -A -o pid= -o pgid= -o etime= 2>/dev/null | RECORDS="$records" perl -e '
    my %rec = map { (split)[0, 1] } grep { /\S/ } split /\n/, $ENV{RECORDS};
    my (%start, %group);
    while (<STDIN>) {
      my ($pid, $pgid, $etime) = split;
      my ($d, $h, $m, $sec) = $etime =~ /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/ or next;
      $start{$pid} = time - ((($d // 0) * 24 + ($h // 0)) * 60 + $m) * 60 - $sec;
      $group{$pid} = $pgid;
    }
    my %trusted = map { $_ => 1 }
      grep { !exists $start{$_} || abs($start{$_} - $rec{$_}) <= 2 } keys %rec;
    print "$_\n" for grep { $trusted{$group{$_}} } keys %group;
  '
}

alive() {
  kill -0 "$1" 2>/dev/null && [[ $(ps -o stat= -p "$1" 2>/dev/null 9>&-) != Z* ]]
}

# sweep <label> <killed 0|1> <slot dir>: kills every process the bun process left: those that
# carry the marker, those in its own process group (its session leader's) and those in
# a group the spawn helper recorded, each group checked to be the one recorded. Waits until each is gone. After a file
# that ended by itself they are survivors and fail the gate; after a file the gate
# killed they are part of that kill, which already failed it.
sweep() {
  local label=$1 killed=$2 slot_dir=$3 slot=${3##*-} pid found=() waited verb
  verb="survivor after"
  ((killed)) && verb="killed with"
  for pid in $(marker_pids "$slot") $(group_pids "$slot_dir/leader" "$slot_dir/pids"); do
    [[ $pid == "$$" ]] && continue
    case " ${found[*]-} " in *" $pid "*) continue ;; esac
    alive "$pid" || continue
    found+=("$pid")
    printf '%s %s: pid %s: %s\n' "$verb" "$label" "$pid" \
      "$(ps -o command= -p "$pid" 2>/dev/null 9>&- | cut -c1-160)"
  done
  : >"$slot_dir/pids"
  ((${#found[@]} == 0)) && return 0
  for pid in "${found[@]}"; do kill -KILL "$pid" 2>/dev/null; done
  for pid in "${found[@]}"; do
    waited=0
    while alive "$pid" && ((waited++ < 100)); do nap 0.1; done
    if alive "$pid"; then
      printf 'pid %s did not end\n' "$pid"
      failures+=("pid $pid, left by $label, could not be ended")
    fi
  done
  if ((!killed)); then
    survivors=$((survivors + ${#found[@]}))
    failures+=("$label left ${#found[@]} process(es) running")
  fi
}

# leftovers <label> <dir> <killed 0|1>: the entries a bun process left in its temp dir.
# A file that ended by itself must leave none; what a killed file left is removed.
leftovers() {
  local label=$1 dir=$2 killed=$3 entry count=0
  while IFS= read -r entry; do
    [[ -n $entry ]] || continue
    count=$((count + 1))
    ((killed)) || failures+=("$label left in the run root: $entry")
  done < <(cd "$dir" 2>/dev/null && find . -mindepth 1 -maxdepth 1 | sed 's#^\./##' | sort)
  ((killed && count > 0)) && printf 'removed %s entries the killed %s left\n' "$count" "$label"
  rm -rf -- "${dir:?}"
}

# stop_watchdog: the ceiling's timer is stopped once it is not needed, so it can never
# signal a pid the system has given to another process.
stop_watchdog() {
  if [[ -n ${watchdog:-} ]]; then
    # Bash reaps asynchronous children itself. Waiting here, inside its TERM trap,
    # can stall on another live child even after this timer has exited.
    kill -KILL "$watchdog" 2>/dev/null
  fi
  watchdog=""
}

# end_current: kills the group of every bun process still running (a slot whose leader
# file is not empty) and sweeps what it left, as after a deadline: the ceiling and an
# interrupt end the run the same way.
end_current() {
  local slot_dir leader label tmp_dir wrapper until
  for slot_dir in "$state"/slot-*; do
    [[ -d $slot_dir ]] || continue
    # A ceiling can interrupt supervise_start before its child publishes the leader.
    # Let the existing startup handshake settle before removing the child's state.
    until=$((SECONDS + cleanup_wait))
    while [[ ! -s $slot_dir/leader && ! -f $slot_dir/exit ]] && ((SECONDS < until)); do
      wrapper=$(cat "$slot_dir/wrapper" 2>/dev/null 9>&-)
      if [[ -n $wrapper ]] && ! alive "$wrapper"; then break; fi
      nap 0.02
    done
    leader=$(cut -d' ' -f1 "$slot_dir/leader" 2>/dev/null 9>&-)
    [[ -n $leader ]] || continue
    kill -KILL -- "-$leader" 2>/dev/null
    label=$(cat "$slot_dir/label" 9>&-)
    tmp_dir=$(cat "$slot_dir/tmp" 9>&-)
    : >"$slot_dir/leader"
    sweep "$label" 1 "$slot_dir"
    leftovers "$label" "$tmp_dir" 1
  done
}

cleanup() {
  stop_watchdog
  stop_hold
  end_current
  rm -rf -- "${run_root:?}" "${state:?}" ${shm_tmp:+"$shm_tmp"}
}
trap cleanup EXIT
# The entry of the file that reap_file is waiting for; it is no longer in running.
reaping=""
# ceiling_whys: the files still running when the ceiling ends the gate fail by timeout.
ceiling_whys() {
  local entry slot f m batch_members
  for entry in ${reaping:+"$reaping"} ${running[@]+"${running[@]}"}; do
    IFS='|' read -r slot f _ <<<"$entry"
    if [[ $f == batch:* ]]; then
      batch_members=()
      while IFS= read -r m; do batch_members+=("$m"); done < <(cut -f1 "$state/slot-$slot/members" 9>&-)
      note_batch_why "$state/slot-$slot/out" 0 1 1 "${batch_members[@]}"
    else
      note_why "$f" "$state/slot-$slot/out" 0 1
    fi
  done
}
trap 'fail_soft "the gate passed its ceiling"; killed_n=$((killed_n + 1)); stop_watchdog; ceiling_whys; end_current; finish; exit $?' TERM
trap 'stop_watchdog; stop_hold; end_current; exit 130' INT

# Each run has a slot: the directory $state/slot-<n>/ with its own leader, exit, pids and
# result files, and its label, deadline (ms), start time, temp dir and late marker. The
# wrapper of a run writes `result` ("run_ms run_code run_late") the moment the command
# ends, so a later wait returns those values whatever the caller did in between.
slots=0
slot_id=0
# supervise_start <deadline seconds> <label> <command...>: starts the command in its own
# session, with its own temp dir under the run root, and sets slot_id. It is not run in
# a command substitution: the background job would be lost.
supervise_start() {
  local deadline_s=$1 label=$2 started slot_dir tmp_dir
  shift 2
  slots=$((slots + 1))
  slot_id=$slots
  slot_dir="$state/slot-$slot_id"
  mkdir -p "$slot_dir"
  tmp_dir="$run_root/$slot_id"
  mkdir -p "$tmp_dir"
  : >"$slot_dir/pids"
  started=$(now_ms)
  printf '%s\n' "$label" >"$slot_dir/label"
  printf '%s\n' "$((deadline_s * 1000))" >"$slot_dir/deadline"
  printf '%s\n' "$started" >"$slot_dir/start"
  printf '%s\n' "$tmp_dir" >"$slot_dir/tmp"
  (
    # The command keeps the real stderr (fd 3); this shell's own notice of a killed
    # child ("Killed ...") goes nowhere.
    if [[ -n ${slot_out:-} ]]; then exec 3>"$slot_out" 1>&3; else exec 3>&2; fi
    exec 2>/dev/null
    perl -MPOSIX -e 'POSIX::setsid() or die "setsid: $!"; open(my $f, ">", shift) or die;
      print $f "$$ ", time, "\n"; close $f; exit 137 if -e shift; exec @ARGV or die "exec: $!"' \
      "$slot_dir/leader" "$state/capped" \
      env TMPDIR="$tmp_dir" PATH="$PATH:$bin_dir" DEVD_TEST_RUN="$marker-s$slot_id-" DEVD_TEST_RUN_PIDS="$slot_dir/pids" \
      DEVD_TEST_RUN_CACHE="$cache" DEVD_TEST_BINARY="$bin_path" "$@" 2>&3 3>&-
    code=$?
    echo "$code" >"$slot_dir/exit"
    late=0
    [[ -f $slot_dir/late ]] && late=1
    echo "$(($(now_ms) - started)) $code $late" >"$slot_dir/result.tmp"
    mv "$slot_dir/result.tmp" "$slot_dir/result"
  ) 9>&- &
  printf '%s\n' "$!" >"$slot_dir/wrapper"
  while [[ ! -s $slot_dir/leader && ! -f $slot_dir/exit ]]; do nap 0.02; done
}

# supervise_wait <slot>: blocks until the run of the slot ends (the group is killed at
# the slot's deadline), sweeps the slot, and sets run_ms, run_code and run_late from the
# values the slot froze when its command ended.
supervise_wait() {
  local slot_dir="$state/slot-$1" label deadline_ms started tmp_dir leader late=0
  label=$(cat "$slot_dir/label" 9>&-)
  deadline_ms=$(cat "$slot_dir/deadline" 9>&-)
  started=$(cat "$slot_dir/start" 9>&-)
  tmp_dir=$(cat "$slot_dir/tmp" 9>&-)
  leader=$(cut -d' ' -f1 "$slot_dir/leader" 2>/dev/null 9>&-)
  if [[ ${DEVD_TEST_RUN_LIB:-} == 1 && -n ${DEVD_TEST_WAIT_HOOK:-} ]]; then
    "$DEVD_TEST_WAIT_HOOK" "$1"
  fi
  while [[ ! -f $slot_dir/result ]]; do
    if ((late == 0 && $(now_ms) - started >= deadline_ms)); then
      late=1
      : >"$slot_dir/late"
      [[ -n $leader ]] && kill -KILL -- "-$leader" 2>/dev/null
    fi
    nap 0.1
  done
  wait "$(cat "$slot_dir/wrapper" 9>&-)" 2>/dev/null
  read -r run_ms run_code run_late <"$slot_dir/result"
  sweep "$label" "$run_late" "$slot_dir"
  leftovers "$label" "$tmp_dir" "$run_late"
  : >"$slot_dir/leader"
}

# supervise <deadline seconds> <label> <command...>: runs the command and waits for it.
# Sets run_ms, run_code, run_late.
supervise() {
  supervise_start "$@"
  supervise_wait "$slot_id"
}

# publish_repo_report: copies the unit report to .devd/junit.xml in the work tree, the
# `test_report` that the repo config names, so a gate that reads that path finds the report
# of a passed or failed run. A plain clone and a worktree both have a top level.
publish_repo_report() {
  ((lib)) && return 0
  [[ -s $unit_report ]] || return 0
  local top
  top=$(git rev-parse --show-toplevel 2>/dev/null 9>&-) || return 0
  mkdir -p "$top/.devd" 9>&- 2>/dev/null || return 0
  cp -f "$unit_report" "$top/.devd/junit.xml" 9>&- 2>/dev/null || true
}

# print_failed_unit_tests: one line, "unit test failed: <file> > <name>", for each failing test
# case of the unit report. It goes last, to stderr, so a caller that keeps only the end of the
# output still sees which test failed.
print_failed_unit_tests() {
  [[ -s $unit_report ]] || return 0
  awk '
    /<testcase / {
      f = ""; n = ""
      if (match($0, / file="[^"]*"/)) f = substr($0, RSTART + 7, RLENGTH - 8)
      if (match($0, / name="[^"]*"/)) n = substr($0, RSTART + 7, RLENGTH - 8)
    }
    /<(failure|error)[ >\/]/ && f != "" { print "unit test failed: " f " > " n }' "$unit_report" 9>&- | sort -u
}

# print_failed_files: one line for each unit and integration test file that failed, with the
# path of the report that holds it. A unit file is named from the JUnit report (a file with
# a failing test case, or a file with no result at all, such as one that failed to load).
print_failed_files() {
  local f named=""
  if ((${#unit_files[@]} > 0)) && ((${unit_ran:-0})); then
    if [[ -s $unit_report ]]; then
      named=$(awk '
        /<testcase / { f = ""; if (match($0, / file="[^"]*"/)) f = substr($0, RSTART + 7, RLENGTH - 8) }
        /<(failure|error)[ >\/]/ && f != "" { print f }' "$unit_report" 9>&- | sort -u)
      while IFS= read -r f; do
        [[ -n $f ]] && printf 'failed unit file: %s (report: %s)\n' "$f" "$unit_report"
      done <<<"$named"
    fi
    if ((${unit_failed:-0})); then
      for f in "${unit_files[@]}"; do
        # After a deadline, a file with a partial result may be one that was cut off.
        if ((${unit_late:-0})) && ! grep -qxF "$f" <<<"$named"; then
          printf 'failed unit file: %s (the unit tier was killed at its deadline; the result may be partial: %s)\n' "$f" "$unit_report"
        elif [[ ! -s $unit_report ]] || ! grep -qF "file=\"$f\"" "$unit_report" 9>&-; then
          local why="" sig
          if ((${unit_code:-0} >= 128)); then
            sig=$(kill -l "$((unit_code - 128))" 2>/dev/null) || sig="signal $((unit_code - 128))"
            why="the unit tier was killed by SIG${sig#SIG}; "
          fi
          printf 'failed unit file: %s (%sno result in the report: %s)\n' "$f" "$why" "$unit_report"
        fi
      done
    fi
  fi
  if [[ -s $integration_report ]]; then
    while IFS=$'\t' read -r f _ _ verdict; do
      [[ $verdict == failed || $verdict == killed ]] &&
        printf 'failed integration file: %s (report: %s)\n' "$f" "$integration_report"
    done <"$integration_report"
  fi
  return 0
}

phases=()
report() {
  printf '\n== report ==\n'
  printf '%s\n' "${phases[@]+"${phases[@]}"}"
  local entry
  while IFS= read -r entry; do
    [[ -n $entry ]] || continue
    failures+=("left in the run root: $entry")
  done < <(cd "$run_root" 2>/dev/null && find . -mindepth 1 -maxdepth 1 | sed 's#^\./##' | sort)
  find "$run_root" -mindepth 1 -delete 2>/dev/null
  if [[ -n ${gate_started:-} ]]; then
    total_ms=$(($(now_ms) - gate_started))
    printf 'total: %s s (target %s s; host load %s on %s cores)\n' "$(secs "$total_ms")" "$TOTAL_BUDGET_S" "$load" "$cores"
    if ((!selected && total_ms > TOTAL_BUDGET_S * 1000)); then
      overrun total "$total_ms" "$TOTAL_BUDGET_S"
    fi
  fi
  local line name seconds budget
  for line in "${overruns[@]+"${overruns[@]}"}"; do
    IFS=$'\t' read -r name seconds budget <<<"$line"
    printf 'over budget: %s %s s (target %s s)\n' "$name" "$seconds" "$budget"
  done
  if [[ -n ${DEVD_TEST_OVERRUN_FILE:-} ]]; then
    printf '%s\n' "${overruns[@]+"${overruns[@]}"}" | grep . >"$DEVD_TEST_OVERRUN_FILE" || : >"$DEVD_TEST_OVERRUN_FILE"
  fi
  printf 'reports: %s, %s\n' "$unit_report" "$integration_report"
  publish_repo_report
  print_load
  if ((${#failures[@]} > 0)); then
    print_failed_files | tee "$attempt_dir/failed.txt"
    printf 'test-run FAILED:\n'
    printf '  %s\n' "${failures[@]}"
    ((${#whys[@]} > 0)) && printf 'why: %s\n' "${whys[@]}"
    ((${#tails[@]} > 0)) && printf '%s\n' "${tails[@]}"
    print_failed_unit_tests >&2
    return 1
  fi
  if ((${stamp:-0})); then bun scripts/gate-stamp.ts finish test 9>&- 2>/dev/null || true; fi
  printf 'test-run passed\n'
}

# phase_load: sets the load figures of the whole test phase, from the snapshot taken when
# it began and one taken now. Under the load-average rule the foreign figure is empty.
phase_load() {
  local share
  load_end=$(read_load 2>/dev/null)
  pressure_end=$(pressure)
  [[ $rule == "load-average rule" ]] && return 0
  snap >"$snap_dir/end"
  share=$(cpu_share "$snap_dir/phase" "$snap_dir/end")
  [[ -n $share ]] && read -r phase_foreign phase_own _ <<<"$share"
  return 0
}
# print_load: the load block of the report.
print_load() {
  [[ -n ${gate_started:-} ]] || return 0
  printf 'load: rule %s; gate wait %s s, run %s s\n' "$rule" "$(secs "$admission_ms")" "$(secs "$(($(now_ms) - gate_started))")"
  printf 'load: load average %s at test start, %s at finish; cpu pressure %s at start, %s at finish\n' \
    "${load_start:-unavailable}" "${load_end:-unavailable}" "$pressure_start" "${pressure_end:-unavailable}"
  printf 'load: foreign busy cores %s at admission, %s over the test phase (own tree %s) on %s cores; cap %s\n' \
    "${foreign_admission:-n/a}" "${phase_foreign:-n/a}" "${phase_own:-n/a}" "$cores" "${jobs:-unset}"
}
# finish: the report, then the exit code. A run that failed only by a file killed at its
# deadline (or the ceiling) is inconclusive (3) when the host was busy by others over the
# whole test phase: foreign busy cores above half the cores. A run with a failed test
# stays 1, and so does a budget overrun with no kill. Under the load-average rule (no
# /proc/stat) the rule is the one that held before: see the exit codes above.
# This is where an idle 4-core host went wrong, not admission (measured with a sampler
# through whole `devd verify` runs): admission passed on try 1 at load 1.4, and the exit 3
# came only from here, because the end reading was the gate's own load (3.9 on 4 cores).
# So on Linux only the load the run did not make itself counts.
finish() {
  local rc=0 busy what
  phase_load
  write_load
  report || rc=$?
  if ((rc == 1 && ${#failures[@]} == soft)); then
    if [[ $rule == "load-average rule" ]]; then
      # The rule as it was: the larger of the load at admission and at the end.
      busy=$(awk -v a="$load" -v b="$load_end" -v c="$cores" 'BEGIN {
        m = ""; if (a != "") m = a + 0
        if (b != "" && (m == "" || b + 0 > m)) m = b + 0
        if (m != "" && m > c / 2) print m }')
      what="load $busy"
    else
      busy=$phase_foreign # decision-input
      what="foreign busy $busy cores"
      if ((killed_n == 0)) || ! over_half "${busy:-0}"; then busy=""; fi
    fi
    if [[ -n $busy ]]; then
      printf 'inconclusive: machine busy (%s on %s cores)\n' "$what" "$cores"
      rc=3
    fi
  fi
  return "$rc"
}

# --- measure (no budgets, no ceiling) ------------------------------------------------
# p95 <ms...>: the 95th percentile of the samples, nearest rank.
p95() {
  printf '%s\n' "$@" | sort -n | awk '{v[NR] = $1} END {r = int(NR * 0.95); if (r < NR * 0.95) r++; print v[r]}'
}
# build_words: the words of the build command, read the way a shell reads them (a quoted
# path stays one word), one for each line.
build_words() {
  perl -MText::ParseWords -e 'print "$_\n" for shellwords(join(" ", @ARGV))' -- "$build_cmd"
}
# binary_key: a hash of every input of the devd binary: the sources, the embedded roles,
# the package and compiler files, the build executable and its version, and the build
# command with its entry script. Prints nothing when it cannot be computed.
binary_key() {
  local f
  {
    # The entry file is any word of the build command that names a file.
    for f in package.json bun.lock tsconfig.json bunfig.toml; do
      printf 'file %s\n' "$f"
      cat "$f" 2>/dev/null
    done
    build_words | while IFS= read -r f; do
      [[ -f $f ]] || continue
      printf 'file %s\n' "$f"
      cat "$f"
    done
    find src roles -type f 2>/dev/null | LC_ALL=C sort | while IFS= read -r f; do
      printf 'file %s\n' "$f"
      cat "$f"
    done
    printf 'bun %s\n%s\n' "$(command -v "$DEVD_TEST_RUN_BUILD_BUN" 2>/dev/null)" "$("$DEVD_TEST_RUN_BUILD_BUN" --version 2>&1)"
    printf 'cmd %s\nflags %s\n' "$build_cmd" "${DEVD_BUILD_FLAGS-unset}"
  } 9>&- | sha256sum | cut -d' ' -f1
}
# build_binary: deletes any old binary at $bin_path, then compiles the CLI there once.
# A binary built from the same inputs by an earlier run is copied from the cache in the
# git directory instead (DEVD_TEST_RUN_NO_BUILD_CACHE=1 turns that off).
# Returns 1 (and records the failure) when the build fails or leaves no file.
build_binary() {
  local limit=120 key="" slot=""
  printf '\n== devd binary ==\n'
  rm -f "${bin_path:?}" "${bin_path:?}.part"
  mkdir -p "$(dirname "$bin_path")"
  export DEVD_TEST_RUN_BUILD_BUN=${DEVD_TEST_RUN_BUILD_BUN:-$test_bun} test_bun
  # shellcheck disable=SC2016
  build_cmd=${DEVD_TEST_RUN_BUILD_CMD:-'bash scripts/build-binary.sh "$1"'}
  if [[ ${DEVD_TEST_RUN_NO_BUILD_CACHE:-} != 1 ]]; then
    key=$(binary_key)
    if [[ -n $key ]]; then
      slot="$reports/binary-cache/$key"
      if [[ -f $slot ]] && cp "$slot" "$bin_path.part" 9>&- && chmod +x "$bin_path.part" && mv "$bin_path.part" "$bin_path"; then
        printf 'devd binary: cached\n'
        phases+=("devd binary: cached")
        return 0
      fi
      rm -f "${bin_path:?}.part"
    fi
  fi
  supervise "$limit" "the devd binary build" bash -c "$build_cmd" build "$bin_path"
  if ((run_late)); then
    killed_n=$((killed_n + 1))
    fail_soft "the devd binary build passed its ${limit} s deadline"
    rm -f "$bin_path"
    return 1
  fi
  if [[ $run_code != 0 || ! -f $bin_path ]]; then
    failures+=("the devd binary build failed (exit $run_code)")
    rm -f "$bin_path"
    return 1
  fi
  phases+=("devd binary: $(secs "$run_ms") s")
  if [[ -n $slot ]]; then
    # Keep one binary: the one of the newest inputs.
    mkdir -p "$reports/binary-cache" && rm -f "${reports:?}"/binary-cache/* 2>/dev/null
    if cp "$bin_path" "$slot.part" 9>&- 2>/dev/null; then mv "$slot.part" "$slot"; else rm -f "${slot:?}.part"; fi
  fi
  return 0
}

# note_tail <label> <exit>: reads output on stdin. For a file that failed with no failing
# test named, adds the last 20 lines of it (stdout and stderr in arrival order) to tails.
# A file that a signal ended is named with the signal. A shorter output is shown in full.
note_tail() {
  local label=$1 code=$2 sig head
  head="output of $label"
  if ((code >= 128)); then
    sig=$(kill -l "$((code - 128))" 2>/dev/null) || sig="signal $((code - 128))"
    head="$head (killed by SIG${sig#SIG})"
  else
    head="$head (exit $code)"
  fi
  tails+=("$head, last 20 lines:"$'\n'"$(tail -n 20 | sed 's/^/  | /')")
}

# note_why <file> <output> <exit> <late>: records why a file failed. The first "(fail)" line
# of its output gives the test name (bun's trailing " [12.00ms]" is cut). Without one the
# word is timeout (killed at its deadline), crash (killed by a signal) or setup (the file
# ended before any test failed). A named-file run streams its output and keeps none, so a
# plain failure of it has no line.
note_why() {
  local file=$1 out=$2 code=$3 late=$4 name=""
  [[ -f $out ]] && name=$(awk '/^\(fail\) / {sub(/^\(fail\) /, ""); sub(/ \[[0-9.]+m?s\]$/, ""); print; exit}' "$out" 9>&-)
  if [[ -n $name ]]; then
    whys+=("$file: first failing test: $name")
  elif ((late)); then
    whys+=("$file: reason: timeout")
  elif ((code >= 128)); then
    whys+=("$file: reason: crash")
    [[ -f $out ]] && note_tail "$file" "$code" <"$out"
  elif [[ -f $out ]]; then
    whys+=("$file: reason: setup")
    note_tail "$file" "$code" <"$out"
  fi
}

# note_batch_why <output> <exit> <late> <all> <file...>: the same for the member files of a
# batch. bun prints "<file>:" before the output of each file, and the first "(fail)" line
# after that header is the first failing test of that file. A member with an "error:" line
# and no failing test failed in setup. With <all> = 1 (the run is known to have failed but
# no member is named, or it was killed) every other member gets the reason word of the batch.
# After a crash, the member with the last header, and any member with none, may be where bun died.
note_batch_why() {
  local out=$1 code=$2 late=$3 all=$4 f sec name word=setup last
  shift 4
  last=$(awk '/^test\/integration\/.*\.test\.ts:$/ {h = $0} END {print h}' "$out" 9>&-)
  if ((late)); then word=timeout; elif ((code >= 128)); then word=crash; fi
  for f in "$@"; do
    sec=$(awk -v f="$f:" '$0 == f {on = 1; next} /^test\/integration\/.*\.test\.ts:$/ {on = 0} on' "$out" 9>&-)
    name=$(awk '/^\(fail\) / {sub(/^\(fail\) /, ""); sub(/ \[[0-9.]+m?s\]$/, ""); print; exit}' <<<"$sec" 9>&-)
    if [[ -n $name ]]; then
      whys+=("$f: first failing test: $name")
    elif ((all)); then
      whys+=("$f: reason: $word")
    elif grep -q '^error: \|^# Unhandled error' <<<"$sec"; then
      whys+=("$f: reason: setup")
      note_tail "$f" "$code" <<<"$sec"
    elif ((code >= 128)) && { [[ $last == "$f:" ]] || ! grep -qxF "$f:" "$out" 9>&-; }; then
      # bun died in the file with the last header, or on one it had not reached.
      whys+=("$f: reason: crash")
      note_tail "$f" "$code" <<<"$sec"
    fi
  done
  # No member is named and the batch was not killed: show the end of the batch output.
  ((all && !late)) && note_tail "the batch ($*)" "$code" <"$out"
}

# reap_file [index]: waits for the running file at the index (default: the oldest), prints its
# output and records its verdict.
reap_file() {
  local idx=${1:-0} entry f budget_ms limit slot verdict=pass kept=() i
  entry=${running[idx]}
  for i in "${!running[@]}"; do ((i == idx)) || kept+=("${running[i]}"); done
  running=(${kept[@]+"${kept[@]}"})
  IFS='|' read -r slot f budget_ms limit <<<"$entry"
  reaping=$entry
  supervise_wait "$slot"
  reaping=""
  if [[ -f $state/slot-$slot/out ]]; then
    printf -- '-- %s\n' "$f"
    cat "$state/slot-$slot/out" 9>&-
  fi
  if [[ $f == batch:* ]]; then
    reap_batch "$slot" "$f" "$budget_ms" "$limit"
    return 0
  fi
  if ((run_late)); then
    verdict=killed
    killed_n=$((killed_n + 1))
    fail_soft "$f was killed at its ${limit} s deadline"
    note_why "$f" "$state/slot-$slot/out" "$run_code" 1
  elif [[ $run_code != 0 ]]; then
    verdict=failed
    failures+=("$f failed (exit $run_code)")
    note_why "$f" "$state/slot-$slot/out" "$run_code" 0
  elif ((run_ms > budget_ms)); then
    verdict=over-budget
    if ((selected)); then
      fail_soft "$f took $(secs "$run_ms") s, over its $(secs "$budget_ms") s budget"
    else
      overrun "$f" "$run_ms" "$(secs "$budget_ms")"
    fi
  fi
  printf '%s\t%s\t%s\t%s\n' "$f" "$(secs "$run_ms")" "$(secs "$budget_ms")" "$verdict" >>"$integration_report"
  phases+=("$(printf '%-48s %6s s (budget %s s) %s' "$f" "$(secs "$run_ms")" "$(secs "$budget_ms")" "$verdict")")
}

# reap_next: reaps the first running file or batch whose run has ended or is past its deadline,
# so a slot is free as soon as any file ends, not when the oldest does. A file past its
# deadline goes to reap_file too: supervise_wait kills its group there.
reap_next() {
  local i slot sd now
  while :; do
    now=$(now_ms)
    for i in "${!running[@]}"; do
      IFS='|' read -r slot _ <<<"${running[i]}"
      sd="$state/slot-$slot"
      if [[ -f $sd/result ]] || ((now - $(<"$sd/start") >= $(<"$sd/deadline"))); then
        reap_file "$i"
        return 0
      fi
    done
    nap 0.1
  done
}

# reap_batch <slot> <name> <budget ms> <limit s>: the verdict of a batch. Every member gets
# one row with time 0.0 and the verdict "batched"; a member that failed is named in the
# failure and gets "failed". One phases line holds the time of the batch against the sum of
# the member budgets.
reap_batch() {
  local slot=$1 name=$2 budget_ms=$3 limit=$4 verdict=pass bad="" f b row_verdict bad_files=() unnamed=0
  local members="$state/slot-$slot/members" out="$state/slot-$slot/out"
  if ((run_late)); then
    verdict=killed
    killed_n=$((killed_n + 1))
    fail_soft "$name was killed at its ${limit} s deadline"
    bad_files=()
    while IFS= read -r f; do bad_files+=("$f"); done < <(cut -f1 "$members")
    note_batch_why "$out" "$run_code" 1 1 "${bad_files[@]}"
  elif [[ $run_code != 0 ]]; then
    verdict=failed
    # bun prints "<file>:" before the output of each file; a "(fail)" line belongs to the last one.
    bad=$(awk '/^test\/integration\/.*\.test\.ts:$/ {cur = substr($0, 1, length($0) - 1)} /^\(fail\)/ && cur != "" {print cur}' "$out" 9>&- | sort -u)
    unnamed=0
    if [[ -z $bad ]]; then
      unnamed=1
      bad=$(cut -f1 "$members")
      failures+=("$name failed (exit $run_code); no member is named in its output: $(tr '\n' ' ' <<<"$bad")")
    else
      while IFS= read -r f; do failures+=("$f failed in $name (exit $run_code)"); done <<<"$bad"
    fi
    bad_files=()
    while IFS= read -r f; do bad_files+=("$f"); done < <(cut -f1 "$members")
    note_batch_why "$out" "$run_code" 0 "$unnamed" "${bad_files[@]}"
  elif ((run_ms > budget_ms)); then
    verdict=over-budget
    overrun "${name/:/-}" "$run_ms" "$(secs "$budget_ms")"
  fi
  while IFS=$'\t' read -r f b; do
    row_verdict=batched
    if [[ $verdict == failed ]] && grep -qxF "$f" <<<"$bad"; then row_verdict=failed; fi
    [[ $verdict == killed ]] && row_verdict=killed
    printf '%s\t%s\t%s\t%s\n' "$f" "0.0" "$b" "$row_verdict" >>"$integration_report"
  done <"$members"
  phases+=("$(printf '%-48s %6s s (budget %s s) %s' "$name ($(grep -c . "$members" 9>&-) files)" "$(secs "$run_ms")" "$(secs "$budget_ms")" "$verdict")")
}

# Test hook: everything above is defined; stop before the measure and gate runs.
if ((lib)); then
  watchdog=""
  return 0
fi

if ((measure > 0)); then
  printf '\n== measure: %s runs each ==\n' "$measure"
  table="$reports/measure.tsv"
  printf 'file\truns_ms\tp95_ms\tbudget_s\n' >"$table"
  targets=()
  ((${#unit_files[@]} > 0)) && targets+=("unit")
  targets+=("${integration_files[@]+"${integration_files[@]}"}")
  if ((${#integration_files[@]} > 0)) && ! build_binary; then
    printf 'measure FAILED:\n'
    printf '  %s\n' "${failures[@]}"
    exit 1
  fi
  for target in "${targets[@]}"; do
    samples=()
    for ((i = 1; i <= measure; i++)); do
      if [[ $target == unit ]]; then
        unit_command
        supervise 60 "the unit tier" "$test_bun" "${unit_cmd[@]}" >/dev/null 2>&1
      else
        supervise 60 "$target" "$test_bun" test --timeout 60000 "$target" >/dev/null 2>&1
      fi
      samples+=("$run_ms")
      if ((run_late)) || [[ $run_code != 0 ]]; then
        failures+=("$target: run $i failed (exit $run_code)")
      fi
    done
    p=$(p95 "${samples[@]}")
    budget=$(awk -v ms="$p" 'BEGIN {b = ms * 2 / 1000; r = int(b * 2); if (r < b * 2) r++; printf "%.1f", r / 2}')
    times=$(for ms in "${samples[@]}"; do secs "$ms"; printf ' '; done)
    printf '%-48s p95 %6s s  budget %5s s  (%s)\n' "$target" "$(secs "$p")" "$budget" "${times% }"
    printf '%s\t%s\t%s\t%s\n' "$target" "${samples[*]}" "$p" "$budget" >>"$table"
  done
  printf 'table: %s\n' "$table"
  if ((${#failures[@]} > 0)); then
    printf 'measure FAILED:\n'
    printf '  %s\n' "${failures[@]}"
    exit 1
  fi
  exit 0
fi

# The ceiling: the gate is stopped at the limit plus the margin, whatever it is doing.
if ((!selected)); then
  watchdog_s=${DEVD_TEST_RUN_WATCHDOG_S:-$CEILING_S}
  if [[ -n ${DEVD_TEST_RUN_WATCHDOG_CMD:-} ]]; then
    # An injected timer: the command runs with this gate's pid and returns when the ceiling is
    # due, then the gate is stopped the same way. It does not depend on the real clock.
    ( $DEVD_TEST_RUN_WATCHDOG_CMD "$$" 9>&-; kill -TERM "$$" ) 9>&- &
    watchdog=$!
    printf 'ceiling: %s s, watchdog pid %s, injected timer\n' "$CEILING_S" "$watchdog"
  else
    perl -e 'sleep shift; kill "TERM", shift' "$watchdog_s" "$$" 9>&- &
    watchdog=$!
    printf 'ceiling: %s s, watchdog pid %s, real timer %s s\n' "$CEILING_S" "$watchdog" "$watchdog_s"
  fi
fi

# A passing full run leaves a gate-pass stamp (src/verify/gate-stamp.ts). The stamp keeps the
# overrun and load lines, so a plain run writes them under .devd/ too.
if ((stamp)); then
  export DEVD_TEST_OVERRUN_FILE=${DEVD_TEST_OVERRUN_FILE:-$root/.devd/test-overrun.tsv}
  export DEVD_TEST_LOAD_FILE=${DEVD_TEST_LOAD_FILE:-$root/.devd/test-load.tsv}
  # A fresh clone, such as the public workflow's, has no .devd folder yet.
  mkdir -p -- "$(dirname -- "$DEVD_TEST_OVERRUN_FILE")" "$(dirname -- "$DEVD_TEST_LOAD_FILE")"
fi

[[ -n ${DEVD_TEST_OVERRUN_FILE:-} ]] && : >"$DEVD_TEST_OVERRUN_FILE"

gate_started=$(now_ms)
load_start=$load
pressure_start=$(pressure)
[[ $rule == "load-average rule" ]] || snap >"$snap_dir/phase"
# The seconds left to the ceiling: the deadline of a unit tier and of a file is at most this.
remaining_s() {
  local left=$(((CEILING_S * 1000 - ($(now_ms) - gate_started) + 999) / 1000))
  ((left < 1)) && left=1
  printf '%s\n' "$left"
}

if ((${#unit_files[@]} > 0)); then
  printf '\n== unit tier ==\n'
  limit=$((UNIT_BUDGET_S * rerun))
  if ((!selected)); then limit=$(remaining_s); fi
  unit_command
  unit_ran=1
  supervise "$limit" "the unit tier" "$test_bun" "${unit_cmd[@]}"
  unit_code=$run_code
  phases+=("unit tier: $(secs "$run_ms") s (budget $((UNIT_BUDGET_S * rerun)) s), exit $run_code")
  if ((run_late)); then
    unit_failed=1
    unit_late=1
    killed_n=$((killed_n + 1))
    fail_soft "the unit tier passed its ${limit} s deadline"
  else
    if [[ $run_code != 0 ]]; then
      unit_failed=1
      failures+=("the unit tier failed (exit $run_code)")
    fi
    if ((!selected)) && ((run_ms > UNIT_BUDGET_S * rerun * 1000)); then
      overrun unit-tier "$run_ms" "$((UNIT_BUDGET_S * rerun))"
    fi
  fi
fi

# budget_of <file>: the budget in seconds of a manifest row; nothing when it has none. The
# manifest is read once, into a table of "file<TAB>budget" lines.
budget_table=""
load_budgets() {
  budget_table=$(perl -MJSON::PP -e 'my $m = shift; local $/; open(my $h, "<", $m) or die "$m: $!";
    for my $r (@{decode_json(<$h>)}) { print "$r->{file}\t$r->{budget_s}\n" }' \
    test/integration/manifest.json)
}
budget_of() {
  awk -F'\t' -v f="${1#test/integration/}" '$1 == f {print $2; exit}' <<<"$budget_table"
}

# A named-file run runs one at a time. DEVD_TEST_RUN_FILE_JOBS overrides the default.
limit_gib=$(read_limit_gib)
file_jobs_rule=explicit
if [[ -n ${DEVD_TEST_RUN_FILE_JOBS:-} ]]; then
  file_jobs=$DEVD_TEST_RUN_FILE_JOBS
else
  file_jobs=$(default_file_jobs "$cores")
  file_jobs_rule=core
  if [[ $limit_gib != none ]]; then
    mem_jobs=$((limit_gib / WORKER_GIB))
    ((mem_jobs >= 1)) || mem_jobs=1
    if ((mem_jobs < file_jobs)); then file_jobs=$mem_jobs; file_jobs_rule=memory; fi
  fi
fi
printf 'file jobs: %s (limit %s GiB, rule %s)\n' "$file_jobs" "$limit_gib" "$file_jobs_rule"
running=()

# light_files: the manifest files marked "light": true, one for each line, with the
# test/integration/ prefix. A full run starts them together, at most 10 in one bun process.
light_files() {
  perl -MJSON::PP -e 'local $/; open(my $h, "<", $ARGV[0]) or exit 0;
    for my $r (@{decode_json(<$h>)}) { print "test/integration/$r->{file}\n" if $r->{light} }' \
    test/integration/manifest.json 2>/dev/null
}

# flush_batch: starts the pending light files (in batch) as one bun test process.
batch=()
batch_budget_ms=0
batch_n=0
flush_batch() {
  ((${#batch[@]} == 0)) && return 0
  local ordered=("${batch[@]}") rev=() i f next_slot limit
  batch_n=$((batch_n + 1))
  if [[ ${DEVD_TEST_RUN_BATCH_REVERSE:-} == 1 ]]; then
    for ((i = ${#batch[@]} - 1; i >= 0; i--)); do rev+=("${batch[i]}"); done
    ordered=("${rev[@]}")
  fi
  # bun sorts plain names itself; a name with a "./" prefix keeps the order given.
  for i in "${!ordered[@]}"; do ordered[i]="./${ordered[i]}"; done
  limit=$(remaining_s)
  while ((${#running[@]} >= file_jobs)); do reap_next; done
  next_slot=$((slots + 1))
  slot_out="$state/slot-$next_slot/out"
  mkdir -p "${slot_out%/out}"
  : >"$state/slot-$next_slot/members"
  for f in "${batch[@]}"; do printf '%s\t%s\n' "$f" "$(budget_of "$f")" >>"$state/slot-$next_slot/members"; done
  supervise_start "$limit" "batch $batch_n" "$test_bun" test --timeout 60000 "${bun_opts[@]+"${bun_opts[@]}"}" "${ordered[@]}"
  running+=("$slot_id|batch:$batch_n|$batch_budget_ms|$limit")
  ((${#running[@]} > peak)) && peak=${#running[@]}
  batch=()
  batch_budget_ms=0
}

if ((${#integration_files[@]} > 0)) && ((!selected && ${unit_failed:-0})); then
  # A full run whose unit tier failed ends in failure either way: skip the build and the tier.
  integration_ran=0
  : >"$integration_report"
  phases+=("integration tier: did not run because the unit tier failed")
elif ((${#integration_files[@]} > 0)) && ! build_binary; then
  integration_ran=0
  : >"$integration_report"
elif ((${#integration_files[@]} > 0)); then
  printf '\n== integration tier ==\n'
  : >"$integration_report"
  tier_started=$(now_ms)
  peak=0
  unbudgeted=0
  load_budgets
  light_list=""
  if ((!selected)) && [[ ${DEVD_TEST_RUN_NO_BATCH:-} != 1 ]]; then
    light_list=$(light_files)
  fi
  for f in "${integration_files[@]}"; do
    budget=$(budget_of "$f")
    if [[ -z $budget ]]; then
      failures+=("$f has no budget in test/integration/manifest.json")
      unbudgeted=$((unbudgeted + 1))
      continue
    fi
    budget_ms=$(awk -v b="$budget" -v n="$rerun" 'BEGIN {printf "%d", b * n * 1000}')
    if [[ -n $light_list && $'\n'$light_list$'\n' == *$'\n'"$f"$'\n'* ]]; then
      batch+=("$f")
      batch_budget_ms=$((batch_budget_ms + budget_ms))
      ((${#batch[@]} >= 10)) && flush_batch
      continue
    fi
    limit=$(((budget_ms + 999) / 1000))
    if ((!selected)); then limit=$(remaining_s); fi
    allowed=1
    if ((!selected)); then allowed=$file_jobs; fi
    while ((${#running[@]} >= allowed)); do reap_next; done
    slot_out=""
    if ((!selected)); then
      slot_out="$state/slot-$((slots + 1))/out"
      mkdir -p "${slot_out%/out}"
    else
      printf -- '-- %s\n' "$f"
    fi
    supervise_start "$limit" "$f" "$test_bun" test --timeout 60000 "${bun_opts[@]+"${bun_opts[@]}"}" "$f"
    running+=("$slot_id|$f|$budget_ms|$limit")
    ((${#running[@]} > peak)) && peak=${#running[@]}
  done
  flush_batch
  while ((${#running[@]} > 0)); do reap_next; done
  # Every discovered file ran exactly once, and never more than file_jobs at the same time.
  ran_n=$(grep -c . "$integration_report" 9>&-)
  dup_n=$(cut -f1 "$integration_report" | sort | uniq -d | grep -c . 9>&-)
  phases+=("integration files: ran $ran_n of ${#integration_files[@]} found, at most $peak at once")
  if ((ran_n + unbudgeted != ${#integration_files[@]} || dup_n > 0)); then
    failures+=("the integration tier ran $ran_n of ${#integration_files[@]} files, $dup_n of them more than once")
  fi
  if ((selected)); then max_at_once=1; else max_at_once=$file_jobs; fi
  ((peak > max_at_once)) && failures+=("$peak integration files ran at once, over the limit of $max_at_once")
  integration_ran=1
  tier_ms=$(($(now_ms) - tier_started))
  phases+=("integration tier: $(secs "$tier_ms") s (budget $((INTEGRATION_BUDGET_S * rerun)) s)")
  if ((!selected && tier_ms > INTEGRATION_BUDGET_S * 1000)); then
    overrun integration-tier "$tier_ms" "$INTEGRATION_BUDGET_S"
  fi
fi

stop_watchdog
finish
