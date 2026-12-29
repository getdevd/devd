#!/usr/bin/env bash
# Live check: the installed disk cleanup keeps a clone that a live process uses, on Ubuntu
# 26.04 (uutils readlink) as on 24.04 (GNU readlink).
#
# usage: bash scripts/cleanup-in-use-check.sh   (from a checkout at the landed commit)
#
# Prints the installed devd version and the SHA-256 of ~/.devd/bin/disk-cleanup.sh, which must
# equal the SHA-256 of scripts/disk-cleanup.sh in this checkout. Then, in an ubuntu:26.04 and
# an ubuntu:24.04 container, a user that is not root has six deploy clones older than 24 hours;
# a live process works in the oldest one. The installed script is mounted read-only. It prints
# the readlink version and the folder list before and after the run. The used clone must be in
# the list after the run and the oldest unused clone must not. The last line is RESULT: PASS or
# RESULT: FAIL. No folder of the host is touched.
set -uo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
installed=${DEVD_HOME:-$HOME/.devd}/bin/disk-cleanup.sh
failed=0
fail() { echo "FAIL: $*"; failed=1; }

# The release script tags each release v<version> on the released commit (or on a version commit
# on top of it). The installed release holds the landed commit when that tag contains it.
version=$(devd --version 2>&1); version_status=$?
echo "devd version: $(tr '\n' ' ' <<<"$version")"
landed=$(git -C "$root" rev-parse HEAD)
echo "landed commit: $landed"
((version_status == 0)) || fail "devd --version failed (exit $version_status)"
number=$(head -n 1 <<<"$version")
if [[ $number =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  git -C "$root" rev-parse -q --verify "refs/tags/v$number^{commit}" >/dev/null ||
    git -C "$root" fetch -q origin "refs/tags/v$number:refs/tags/v$number" 2>/dev/null
  if ! git -C "$root" rev-parse -q --verify "refs/tags/v$number^{commit}" >/dev/null; then
    fail "the release tag v$number of the installed devd is not in origin"
  elif git -C "$root" merge-base --is-ancestor "$landed" "refs/tags/v$number^{commit}"; then
    echo "release tag v$number: $(git -C "$root" rev-parse "refs/tags/v$number^{commit}") contains the landed commit"
  else
    fail "the release tag v$number of the installed devd does not contain the landed commit"
  fi
else
  fail "devd --version prints no version number"
fi
[[ -f $installed ]] || { echo "FAIL: $installed is missing"; echo "RESULT: FAIL"; exit 1; }
want=$(sha256sum "$root/scripts/disk-cleanup.sh" | cut -d' ' -f1)
have=$(sha256sum "$installed" | cut -d' ' -f1)
echo "installed disk-cleanup.sh sha256: $have"
echo "checkout  disk-cleanup.sh sha256: $want"
[[ $have == "$want" ]] || fail "the installed script differs from scripts/disk-cleanup.sh of this checkout"

# Runs as the user "tester" (not root) inside the container.
inner=$(mktemp)
chmod 644 "$inner"
trap 'rm -f -- "${inner:?}"' EXIT
cat >"$inner" <<'INNER'
set -u
d=$HOME/deploy/devd
mkdir -p "$d" "$HOME/home" "$HOME/coord" "$HOME/pmv" "$HOME/tmp"
i=0
for c in 1 2 3 4 5 6; do
  n=$(printf "$c%.0s" $(seq 40))-$i
  mkdir -p "$d/$n/.git"; head -c 5000 /dev/zero >"$d/$n/file.txt"
  touch -d "$((7 - i)) days ago" "$d/$n"
  i=$((i + 1))
done
used=$(ls "$d" | sort | head -1)
unused=$(ls "$d" | sort | sed -n 2p)
(cd "$d/$used" && exec sleep 300) &
sleep 1
echo "readlink: $(readlink --version 2>&1 | head -1)"
echo "used clone: $used"; echo "unused clone: $unused"
echo "before:"; ls "$d" | sed 's/^/  /'
HOME=$HOME/home DEVD_CLEANUP_DEPLOY=$d DEVD_CLEANUP_COORD=$HOME/coord DEVD_CLEANUP_PMV=$HOME/pmv \
  DEVD_CLEANUP_TMP=$HOME/tmp bash /opt/disk-cleanup.sh --apply >"$HOME/run.log" 2>&1
echo "exit: $?"
echo "after:"; ls "$d" | sed 's/^/  /'
[ -d "$d/$used" ] || echo "FAIL: the used clone is gone"
[ ! -d "$d/$unused" ] || echo "FAIL: the unused clone is still there"
kill %1 2>/dev/null
INNER

for image in ubuntu:26.04 ubuntu:24.04; do
  echo "== $image"
  out=$(docker run --rm -v "$installed:/opt/disk-cleanup.sh:ro" -v "$inner:/opt/inner.sh:ro" "$image" bash -c '
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq >/dev/null && apt-get install -y -qq git python3 >/dev/null 2>&1
    useradd -m tester && su tester -c "bash /opt/inner.sh"' 2>&1)
  echo "$out"
  grep -q '^FAIL' <<<"$out" && fail "$image: the cleanup result is wrong"
  grep -q '^after:' <<<"$out" || fail "$image: the run did not finish"
done
if ((failed)); then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: PASS"
