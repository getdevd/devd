#!/usr/bin/env bash
# The lint step for owner identifiers: runs scripts/owner-scan.sh on the given paths
# (default: the current directory) and exits non-zero on a hit. The rules come from
# OWNER_SCAN_RULES (default ~/.devd/owner-scan.rules). When that file is missing or has
# no rule line, it prints one warning line and exits 0, so a machine without it is not blocked.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
rules="${OWNER_SCAN_RULES:-$HOME/.devd/owner-scan.rules}"

if ! [ -f "$rules" ] || ! grep -Eqv '^[[:space:]]*(#|$)' "$rules"; then
  echo "owner-scan: skipped, no rules in $rules"
  exit 0
fi
[ "$#" -gt 0 ] || set -- .
exec bash "$here/owner-scan.sh" "$@"
