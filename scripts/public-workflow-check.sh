#!/usr/bin/env bash
# Real run: the last step of the public test workflow passes in a copy of the installed release.
#
# usage: scripts/public-workflow-check.sh   (run inside a clone of the devd repository)
#
# Exports the tag of the installed devd version (a clone checked out at the tag) to an empty
# folder, installs the packages there, and runs the command of the last step of the exported .github/workflows/ci.yml in
# that folder. Prints the tag, whether the tag contains the commit that added this script,
# and the command (it must be `bun run test:gate`). Exit 0 only when the gate exits 0.
set -uo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root" || exit 1

installed=$(devd --version | head -n 1 | tr -d '[:space:]')
[[ -n $installed ]] || { echo "FAIL: devd --version printed nothing"; exit 1; }
tag=v$installed
echo "tag: $tag"

landed=$(git log --diff-filter=A --format=%H -n 1 -- scripts/public-workflow-check.sh)
[[ -n $landed ]] || { echo "FAIL: no commit adds scripts/public-workflow-check.sh"; exit 1; }
git rev-parse --verify --quiet "refs/tags/$tag" >/dev/null || git fetch --quiet origin "refs/tags/$tag:refs/tags/$tag" ||
  { echo "FAIL: tag $tag not found"; exit 1; }
if git merge-base --is-ancestor "$landed" "$tag"; then
  echo "tag contains landed commit: yes ($landed)"
else
  echo "tag contains landed commit: no ($landed)"
  echo "RESULT: FAIL"
  exit 1
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/devd-public-workflow.XXXXXX")
trap 'rm -rf -- "${work:?}"' EXIT
copy=$work/copy
# Like the workflow's checkout, the copy is a git clone with history and tags at the tag: some
# gate tests need a repository.
git clone --quiet --no-hardlinks "$root" "$copy" || { echo "FAIL: clone for $tag"; exit 1; }
git -C "$copy" checkout --quiet "$tag" || { echo "FAIL: checkout of $tag"; exit 1; }

# The last "run:" line of the workflow is the last step.
cmd=$(grep -E '^[[:space:]]*-?[[:space:]]*run:[[:space:]]+[^|>]' "$copy/.github/workflows/ci.yml" | tail -n 1 |
  sed -E 's/^[[:space:]]*-?[[:space:]]*run:[[:space:]]+//')
echo "command: $cmd"
[[ $cmd == "bun run test:gate" ]] || { echo "FAIL: the last step is not bun run test:gate"; echo "RESULT: FAIL"; exit 1; }

(cd "$copy" && bun install --frozen-lockfile) || { echo "FAIL: bun install"; echo "RESULT: FAIL"; exit 1; }
# A devd session sets TMPDIR to a folder on disk; the gate uses /dev/shm only when TMPDIR is unset.
(cd "$copy" && env -u TMPDIR bash -c "$cmd")
code=$?
if ((code == 0)); then echo "RESULT: PASS"; else echo "RESULT: FAIL (gate exit $code)"; fi
exit $code
