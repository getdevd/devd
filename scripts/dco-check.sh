#!/usr/bin/env bash
# usage: dco-check.sh <base> <head>
# Fails, and names each commit, when any commit (merges too) in base..head has no
# `Signed-off-by:` trailer line.
set -uo pipefail
base=${1:?usage: dco-check.sh <base> <head>}
head=${2:?usage: dco-check.sh <base> <head>}
bad=0
while read -r sha; do
  if ! git show -s --format=%B "$sha" | grep -Eq '^Signed-off-by: .+ <.+>[[:space:]]*$'; then
    printf 'DCO: commit %s has no Signed-off-by line\n' "$sha"
    bad=1
  fi
done < <(git rev-list "$base..$head")
exit "$bad"
