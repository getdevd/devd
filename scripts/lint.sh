#!/usr/bin/env bash
# The single static-check entry point (`bun run lint`). Runs every check, even after
# one fails, prints one section per check, and ends with a summary. Exits 1 when any
# check failed.
#
# Checks: tsc --noEmit, biome ci, knip, dependency-cruiser, shellcheck on
# scripts/*.sh, gitleaks on the working tree and the git history, scripts/audit.sh,
# test-hygiene (lint/test-hygiene.ts over test/) and test-tiers (lint/test-tiers.ts:
# every test file in one tier, every integration file budgeted) and owner-scan
# (scripts/lint-owner-scan.sh: no owner identifier in a tracked file).
#
# Lint has its own wall budget, LINT_BUDGET_S (60 s), outside the test gate's. The
# script runs itself in a session of its own under a supervisor that reads the
# monotonic clock: at the budget it kills that whole process tree and fails, whatever
# check is running. Each section's time is printed.
#
# LINT_CHECKS: a comma-separated list of check names runs only those checks (the
# summary then lists only them). An unknown name is a usage error (exit 2).
set -uo pipefail

LINT_BUDGET_S=60

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root" || exit 2

# now_ms: the monotonic clock in milliseconds; it never steps with the wall clock.
now_ms() {
  perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC \
    -e 'printf "%d\n", clock_gettime(CLOCK_MONOTONIC) * 1000'
}

# The supervisor: runs this script again in a session of its own and kills that
# session's process group at the budget. A trapped INT or TERM ends it the same way.
if [[ -z ${DEVD_LINT_SUPERVISED:-} ]]; then
  lint_state=$(mktemp -d "${TMPDIR:-/tmp}/devd-lint.XXXXXX") || exit 2
  lint_leader=""
  # shellcheck disable=SC2329 # run by the EXIT trap
  stop_lint() {
    [[ -n $lint_leader ]] && kill -KILL -- "-$lint_leader" 2>/dev/null
    rm -rf -- "${lint_state:?}"
  }
  trap stop_lint EXIT
  trap 'exit 130' INT TERM
  lint_started=$(now_ms)
  (
    exec 3>&2 2>/dev/null
    DEVD_LINT_SUPERVISED=1 DEVD_LINT_OUT="$lint_state/out" perl -MPOSIX -e 'POSIX::setsid() or die "setsid: $!";
      open(my $f, ">", shift) or die; print $f "$$\n"; close $f; exec @ARGV or die "exec: $!"' \
      "$lint_state/leader" bash "${BASH_SOURCE[0]}" "$@" 2>&3 3>&-
    echo "$?" >"$lint_state/exit"
  ) &
  lint_wrapper=$!
  while [[ ! -s $lint_state/leader && ! -f $lint_state/exit ]]; do
    sleep 0.02 &
    wait "$!"
  done
  lint_leader=$(cat "$lint_state/leader" 2>/dev/null)
  while [[ ! -f $lint_state/exit ]]; do
    if (($(now_ms) - lint_started >= LINT_BUDGET_S * 1000)); then
      kill -KILL -- "-$lint_leader" 2>/dev/null
      wait "$lint_wrapper" 2>/dev/null
      lint_leader=""
      printf '\nlint FAILED: over its %s s budget; every check still running was killed\n' \
        "$LINT_BUDGET_S"
      exit 1
    fi
    sleep 0.1 &
    wait "$!"
  done
  wait "$lint_wrapper" 2>/dev/null
  lint_leader=""
  exit "$(cat "$lint_state/exit")"
fi

bun_bin=${BUN:-bun}
failed=()
summary=()
timings=()
# The supervisor owns this directory and removes it, even when it kills this process.
out_dir=${DEVD_LINT_OUT:?}
mkdir -p -- "$out_dir" || exit 2

# section <name> <command...>: runs one check and records its output, verdict and time in
# "$out_dir/<name>.{out,verdict,time}". The checks run at the same time (see run_check).
section() {
  local name=$1 started verdict=PASS
  shift
  started=$(now_ms)
  {
    printf '\n== %s ==\n' "$name"
    if "$@"; then
      printf -- '-- %s: PASS\n' "$name"
    else
      verdict=FAIL
      printf -- '-- %s: FAIL\n' "$name"
    fi
  } >"$out_dir/$name.out" 2>&1
  printf '%s' "$verdict" >"$out_dir/$name.verdict"
  awk -v ms="$(($(now_ms) - started))" 'BEGIN {printf "%.1fs", ms / 1000}' >"$out_dir/$name.time"
}

# need <tool>: fails with a clear message when a native tool is missing.
need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf '%s is not installed (not found on PATH); run scripts/install-dev-tools.sh\n' "$1"
    return 1
  fi
}

check_tsc() {
  "$bun_bin" run --bun lint:tsc
}

check_biome() {
  "$bun_bin" run --bun lint:biome
}

check_knip() {
  "$bun_bin" run --bun lint:knip
}

check_depcruise() {
  "$bun_bin" run --bun lint:deps
}

check_shellcheck() {
  need shellcheck || return 1
  local files=()
  local f
  for f in scripts/*.sh; do
    [[ -e $f ]] && files+=("$f")
  done
  [[ ${#files[@]} -eq 0 ]] && return 0
  # The tool is single-threaded: spread the files over the cores. A failing batch
  # makes xargs exit non-zero.
  printf '%s\0' "${files[@]}" | xargs -0 -n 8 -P "$(nproc 2>/dev/null || echo 4)" shellcheck
}

check_gitleaks() {
  need gitleaks || return 1
  local status=0
  printf 'working tree:\n'
  gitleaks dir --no-banner --redact --verbose --config .gitleaks.toml . || status=1
  # The history scan covers the commits since the merge base with origin/main. The full
  # history is scanned when there is no base, or when DEVD_LINT_FULL_HISTORY=1 asks for it
  # (CI does).
  local base="" log_opts=()
  if [[ ${DEVD_LINT_FULL_HISTORY:-} != 1 ]]; then
    base=$(git merge-base HEAD origin/main 2>/dev/null) || base=""
  fi
  if [[ -z $base ]]; then
    printf 'history (all commits):\n'
  elif [[ $base == "$(git rev-parse HEAD)" ]]; then
    printf 'history: no commit after the merge base with origin/main\n'
    return "$status"
  else
    printf 'history (since the merge base with origin/main, %s):\n' "${base:0:12}"
    log_opts=("--log-opts=$base..HEAD")
  fi
  gitleaks git --no-banner --redact --verbose --config .gitleaks.toml "${log_opts[@]+"${log_opts[@]}"}" . || status=1
  return "$status"
}

check_audit() {
  if [[ ${DEVD_VERIFIER_AUDITED_BUN_LOCK:-} == 1 ]]; then
    printf 'Dependency audit passed in the trusted verifier for this revision.\n'
    return 0
  fi
  bash scripts/audit.sh
}

check_test_hygiene() {
  "$bun_bin" lint/test-hygiene.ts "$root"
}

check_test_tiers() {
  "$bun_bin" lint/test-tiers.ts "$root"
}

check_owner_scan() {
  bash scripts/lint-owner-scan.sh .
}

checks=(tsc biome knip dependency-cruiser shellcheck gitleaks audit test-hygiene test-tiers owner-scan)
selected=("${checks[@]}")
if [[ -n ${LINT_CHECKS:-} ]]; then
  IFS=, read -r -a selected <<<"$LINT_CHECKS"
  for name in "${selected[@]}"; do
    known=0
    for check in "${checks[@]}"; do [[ $name == "$check" ]] && known=1; done
    if [[ $known -eq 0 ]]; then
      printf 'lint.sh: unknown check in LINT_CHECKS: %s (known: %s)\n' "$name" "${checks[*]}" >&2
      exit 2
    fi
  done
fi

# run_check <name>: starts the check in the background when LINT_CHECKS selects it. The
# checks only read the tree, so they run side by side. They stay in this session, so the
# supervisor's budget kill reaches every one.
started_checks=()
run_check() {
  local name=$1 want
  for want in "${selected[@]}"; do
    if [[ $want == "$name" ]]; then
      case $name in
        tsc) section tsc check_tsc & ;;
        biome) section biome check_biome & ;;
        knip) section knip check_knip & ;;
        dependency-cruiser) section dependency-cruiser check_depcruise & ;;
        shellcheck) section shellcheck check_shellcheck & ;;
        gitleaks) section gitleaks check_gitleaks & ;;
        audit) section audit check_audit & ;;
        test-hygiene) section test-hygiene check_test_hygiene & ;;
        test-tiers) section test-tiers check_test_tiers & ;;
        owner-scan) section owner-scan check_owner_scan & ;;
      esac
      started_checks+=("$name")
      return
    fi
  done
}

# A full run leaves a gate-pass stamp that `devd verify` can reuse (src/verify/gate-stamp.ts).
stamp=0
if [[ -z ${LINT_CHECKS:-} && -f scripts/gate-stamp.ts ]]; then
  stamp=1
  "$bun_bin" scripts/gate-stamp.ts begin lint 2>/dev/null || stamp=0
fi

lint_started=$(now_ms)
for check in "${checks[@]}"; do run_check "$check"; done
wait
lint_ms=$(($(now_ms) - lint_started))

# The sections print in the fixed order, whatever order the checks ended in.
for name in "${started_checks[@]}"; do
  cat "$out_dir/$name.out"
  verdict=$(cat "$out_dir/$name.verdict" 2>/dev/null || printf FAIL)
  summary+=("$name=$verdict")
  [[ $verdict == PASS ]] || failed+=("$name")
  timings+=("$name=$(cat "$out_dir/$name.time" 2>/dev/null || printf '?')")
done

printf '\nlint times: %s; total %s (budget %s s)\n' "${timings[*]}" \
  "$(awk -v ms="$lint_ms" 'BEGIN {printf "%.1fs", ms / 1000}')" "$LINT_BUDGET_S"
if ((lint_ms > LINT_BUDGET_S * 1000)); then
  failed+=("over-budget")
fi
printf '\nlint summary: %s\n' "${summary[*]}"
if [[ ${#failed[@]} -gt 0 ]]; then
  printf 'lint FAILED: %s\n' "${failed[*]}"
  exit 1
fi
((stamp)) && { "$bun_bin" scripts/gate-stamp.ts finish lint 2>/dev/null || true; }
printf 'lint passed\n'
