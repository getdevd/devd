#!/usr/bin/env bash
# Checks the dependency lockfile for advisories of high severity or worse and exits
# with the status of `bun audit --audit-level=high`.
#
# usage: scripts/audit.sh [lockfile]
#
# The lockfile defaults to the repo's bun.lock. Its package.json is read from the same
# directory. The audit runs on a temp copy of the two files, so a test can point it at
# a fixture lockfile without touching the repo.
set -euo pipefail

die() {
  printf 'audit.sh: %s\n' "$*" >&2
  exit 2
}

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
lockfile=${1:-${DEVD_AUDIT_LOCKFILE:-$root/bun.lock}}
[[ -f $lockfile ]] || die "lockfile not found: $lockfile"
manifest="$(dirname "$lockfile")/package.json"
[[ -f $manifest ]] || die "package.json not found next to $lockfile"

work=$(mktemp -d "${TMPDIR:-/tmp}/devd-audit.XXXXXX")
trap 'rm -rf -- "${work:?}"' EXIT
cp "$lockfile" "$work/bun.lock"
cp "$manifest" "$work/package.json"

cd "$work"
# Ignored by owner order on 2026-11-17: picomatch ReDoS, no patched version exists. Only the
# lint tools knip and dependency-cruiser use picomatch. Remove the id when a fix is published.
status=0
bun audit --audit-level=high --ignore=GHSA-fc5q-39xc-vjpf || status=$?
exit "$status"
