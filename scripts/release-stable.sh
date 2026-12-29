#!/usr/bin/env bash
# Marks one release stable: the public default that scripts/install.sh installs.
# A maintainer runs it by hand; the release job never does.
#
# usage: scripts/release-stable.sh <version>      (for example 1.2.3)
#
# scripts/release.sh makes every release a GitHub pre-release. This runs
# `gh release edit v<version> --prerelease=false --latest`. It changes the state of the
# release only: the binaries and checksums.txt stay as the pre-release has them.
# It refuses a version that has no release, and a version lower than the current stable one.
# GH_REPO (owner/name) picks another repository than the one of the checkout.
set -euo pipefail

die() {
  printf 'release-stable.sh: %s\n' "$*" >&2
  exit 1
}

[[ $# -eq 1 ]] || die "usage: scripts/release-stable.sh <version>"
version=${1#v}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "not a version: $1"
tag="v$version"

gh release view "$tag" >/dev/null 2>&1 || die "there is no release $tag; nothing was changed"

# The current stable release is the repository's latest release, read directly. A repository
# with no stable release has none; any other failure of the lookup stops the script.
current=""
if latest=$(gh release view --json tagName --jq .tagName 2>&1); then
  current=$latest
elif [[ $latest != *"release not found"* ]]; then
  die "could not read the current stable release; nothing was changed"
fi
if [[ -n $current ]]; then
  [[ $current =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the current stable release $current is not a version; nothing was changed"
  [[ $(printf '%s\n%s\n' "$current" "$tag" | sort -V | head -n 1) == "$current" ]] ||
    die "$tag is lower than the current stable release $current; nothing was changed"
fi

gh release edit "$tag" --prerelease=false --latest
printf 'stable %s\n' "$tag"
