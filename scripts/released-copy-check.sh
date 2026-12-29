#!/usr/bin/env bash
# Real run: two unit tests pass in a copy of the installed release.
#
# usage: scripts/released-copy-check.sh   (run inside a clone of the devd repository)
#
# Exports the tag of the installed devd version to an empty folder, installs the packages
# there, and runs resume-hold.test.ts and poll-reminder-digest.test.ts with the unit
# preload and an empty home folder. Prints the tag, whether the tag contains the commit
# that added this script, and the version in the exported package.json (it must equal the
# installed version and not 0.9.208). Exit 0 only when both files run with 0 failures.
set -uo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root" || exit 1

installed=$(devd --version | head -n 1 | tr -d '[:space:]')
[[ -n $installed ]] || { echo "FAIL: devd --version printed nothing"; exit 1; }
tag=v$installed
echo "tag: $tag"

landed=$(git log --diff-filter=A --format=%H -n 1 -- scripts/released-copy-check.sh)
[[ -n $landed ]] || { echo "FAIL: no commit adds scripts/released-copy-check.sh"; exit 1; }
git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null || git fetch --quiet origin "refs/tags/$tag:refs/tags/$tag" ||
  { echo "FAIL: tag $tag not found"; exit 1; }
if git merge-base --is-ancestor "$landed" "$tag"; then
  echo "tag contains landed commit: yes ($landed)"
else
  echo "tag contains landed commit: no ($landed)"
  echo "RESULT: FAIL"
  exit 1
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/devd-released-copy.XXXXXX")
trap 'rm -rf -- "${work:?}"' EXIT
copy=$work/copy
mkdir -p "$copy" "$work/home"
git archive "$tag" | tar -x -C "$copy" || { echo "FAIL: export of $tag"; exit 1; }

exported=$(bun -e 'console.log(JSON.parse(await Bun.file(process.argv[1]).text()).version)' "$copy/package.json")
echo "exported package.json version: $exported"
echo "installed version: $installed"
[[ $exported == "$installed" ]] || { echo "FAIL: exported version differs from installed"; echo "RESULT: FAIL"; exit 1; }
[[ $exported != 0.9.208 ]] || { echo "FAIL: exported version is the development version"; echo "RESULT: FAIL"; exit 1; }

(cd "$copy" && bun install --frozen-lockfile) || { echo "FAIL: bun install"; echo "RESULT: FAIL"; exit 1; }
(cd "$copy" && HOME=$work/home bun test --preload ./test/unit/guard.ts --timeout 10000 \
  test/unit/tick/resume-hold.test.ts test/unit/cli/poll-reminder-digest.test.ts)
code=$?
if ((code == 0)); then echo "RESULT: PASS"; else echo "RESULT: FAIL (bun test exit $code)"; fi
exit $code
