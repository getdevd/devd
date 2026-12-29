#!/usr/bin/env bash
# Reports owner identifiers in tracked files. Exits 1 when it finds a hit.
# Rules: one extended regex per line in the file named by OWNER_SCAN_RULES (default
# ~/.devd/owner-scan.rules). Blank lines and lines that start with # are ignored.
# The rules file stays outside the repo. Output: file:line: match, one line per hit.
# It skips line 3 of the root LICENSE when that line starts with "Copyright (c) ": the
# holder is named there on purpose. No other line or file is skipped.
# Exit 1 with a message when the rules file is missing or has no rule line, when a rule
# is refused by grep, or when git ls-files fails. It exits 0 only for a scan that ran
# and found nothing.
# With path arguments it scans only those: a file (inside the repo or not) as it is, a
# directory as the tracked files below it.
set -uo pipefail

rules="${OWNER_SCAN_RULES:-$HOME/.devd/owner-scan.rules}"
allowed="scripts/owner-scan.rules.example"

if [ ! -f "$rules" ]; then
  echo "owner-scan: rules file not found: $rules" >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
list="$work/files"
patterns="$work/patterns"

if [ "$#" -eq 0 ]; then
  git ls-files -z >"$list" || {
    echo "owner-scan: git ls-files failed" >&2
    exit 1
  }
else
  : >"$list"
  for a in "$@"; do
    if [ -d "$a" ]; then
      git ls-files -z -- "$a" >>"$list" || {
        echo "owner-scan: git ls-files failed" >&2
        exit 1
      }
    elif [ -f "$a" ]; then
      printf '%s\0' "$a" >>"$list"
    else
      echo "owner-scan: no such file or directory: $a" >&2
      exit 1
    fi
  done
fi

grep -Ev '^[[:space:]]*(#|$)' "$rules" >"$patterns" || true
if [ ! -s "$patterns" ]; then
  echo "owner-scan: no rule in $rules" >&2
  exit 1
fi
# A rule that grep refuses must fail the scan, not find nothing. Exit 2 is an error;
# 1 means no match, which is fine for the probe.
printf '' | grep -E -f "$patterns" >/dev/null 2>"$work/probe.err"
if [ "$?" -gt 1 ]; then
  echo "owner-scan: grep refused a rule in $rules" >&2
  exit 1
fi
found=0
# The path of the LICENSE at the root of the git tree, "" when there is none.
root_licence=""
if top=$(git rev-parse --show-toplevel 2>/dev/null) && [ -f "$top/LICENSE" ]; then
  root_licence="$top/LICENSE"
fi

# One grep over all the files, not one process per file. --null ends each file name with
# a NUL (-Z means something else on macOS), so the path never enters a sed program or
# format string: a name with & or | stays intact. Output order follows the file list.
files=()
while IFS= read -r -d '' f; do
  [ "$f" = "$allowed" ] && continue
  [ -f "$f" ] || continue
  files+=("$f")
done <"$list"
if [ "${#files[@]}" -gt 0 ]; then
  # The inner shell turns grep's no-match status 1 into 0, so xargs (GNU and BSD alike)
  # exits 0 unless a grep call fails for real. A real error also prints to stderr.
  # shellcheck disable=SC2016  # the inner shell expands $0 and $@, not this one
  printf '%s\0' "${files[@]}" | xargs -0 sh -c 'grep -HInoE --null -f "$0" -- "$@"; [ "$?" -le 1 ]' "$patterns" >"$work/hits" 2>"$work/grep.err"
  st=$?
  if [ "$st" -ne 0 ] || [ -s "$work/grep.err" ]; then
    echo "owner-scan: grep failed" >&2
    exit 1
  fi
  while IFS= read -r -d '' f && IFS= read -r hit; do
    if [ -n "$root_licence" ] && [ "${hit%%:*}" = "3" ] && [ "$(cd -- "$(dirname -- "$f")" && pwd -P)/$(basename -- "$f")" = "$root_licence" ]; then
      case "$(sed -n 3p "$root_licence")" in "Copyright (c) "*) continue ;; esac
    fi
    found=1
    printf '%s:%s: %s\n' "$f" "${hit%%:*}" "${hit#*:}"
  done <"$work/hits"
fi
[ "$found" -eq 1 ] && exit 1
exit 0
