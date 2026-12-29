#!/usr/bin/env bash
# Publishes the checked-out commit as the next devd release. It is the repo's
# `release.staging_command`: the HQ tick runs it in a fresh clone at each landed commit.
#
# usage: scripts/release.sh   (no argument)
#
# The version is the newest v<major>.<minor>.<patch> tag plus one patch; with no such tag, the
# version of package.json plus one patch. When the three files
# hold that version already (a release card set it), the checked-out commit is tagged as it is.
# Otherwise the script makes one commit on top of the checked-out commit that sets that version in package.json,
# plugin/.claude-plugin/plugin.json and .claude-plugin/marketplace.json, builds the binaries
# and checksums.txt from it (the release also gets install.sh), tags it v<version>, pushes only the tag, creates the GitHub release
# with `gh release create`, runs `devd machine sync <version>`, and then removes dist/<tag>, the
# build output. A failed run keeps that folder. No branch is pushed:
# the default branch never gets the version commit. It runs no lint and no tests: the landed
# commit passed them before it landed.
#
# Every release is made as a GitHub pre-release. A maintainer marks one stable with
# scripts/release-stable.sh; `releases/latest`, which install.sh reads, skips a pre-release.
#
# A rerun at a commit that has a release tag (on a commit whose parent it is, or on itself)
# makes no second tag: it finishes what is missing and runs the sync again.
# Every step that fails stops the script with a non-zero exit; no later step runs.
set -euo pipefail

die() {
  printf 'release.sh: %s\n' "$*" >&2
  exit 1
}

[[ $# -eq 0 ]] || die "usage: scripts/release.sh (no argument: the version is the newest tag plus one patch)"

# One host-wide lock, taken before any check. mkdir is atomic. A held lock is waited for, never
# removed or taken over here. The lock is the directory alone.
lock=${DEVD_RELEASE_LOCK_DIR:-${TMPDIR:-/tmp}/devd-release-$(id -u).lock}
# The script changes directory later, so the lock path must not depend on where it runs.
[[ $lock == /* ]] || lock=$PWD/$lock
have_lock=""
# cleanup is safe to call twice: no signal can start it again, and the held flag is cleared
# before the lock is removed, so a second call never removes a lock that another run took.
cleanup() {
  trap '' INT TERM HUP
  local held=$have_lock
  have_lock=""
  [[ -z $held ]] || rm -rf "${lock:?}"
}
trap cleanup EXIT
# A signal during the acquisition is held until have_lock is set, so the lock is never leaked.
signalled=""
trap 'signalled=1' INT TERM HUP
# A held lock is waited for: every 5 seconds, up to RELEASE_LOCK_WAIT_SECONDS (default 600).
# Then the run exits 75 (EX_TEMPFAIL), which the deploy step reads as "try again later".
wait_total=${RELEASE_LOCK_WAIT_SECONDS:-600}
[[ $wait_total =~ ^[0-9]+$ ]] || die "RELEASE_LOCK_WAIT_SECONDS must be a whole number of seconds"
waited=0
while ! mkdir "$lock" 2>/dev/null; do
  [[ -z $signalled ]] || exit 1
  if ((waited >= wait_total)); then
    printf 'release lock busy\n' >&2
    exit 75
  fi
  step=$((wait_total - waited < 5 ? wait_total - waited : 5))
  printf 'release.sh: the release lock %s is held; waited %ss of %ss\n' "$lock" "$waited" "$wait_total" >&2
  sleep "$step"
  waited=$((waited + step))
done
have_lock=1
trap 'cleanup; exit 1' INT TERM HUP
[[ -z $signalled ]] || exit 1

root=$(git rev-parse --show-toplevel) || die "not inside a git checkout"
cd "$root"

[[ -z $(git status --porcelain) ]] || die "the working tree is dirty; commit or stash first"

# The version commit and the tag need an author. A host with no git identity gets this one.
if ! git config user.name >/dev/null; then
  export GIT_AUTHOR_NAME="devd release" GIT_COMMITTER_NAME="devd release"
fi
if ! git config user.email >/dev/null; then
  export GIT_AUTHOR_EMAIL="devd-release@localhost" GIT_COMMITTER_EMAIL="devd-release@localhost"
fi

head=$(git rev-parse HEAD)
git fetch -q origin 'refs/tags/v*:refs/tags/v*' || die "could not fetch the release tags of origin"

is_version_tag() {
  [[ $1 =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

# A release tag of this commit: on a commit whose first parent is $head, or on $head itself.
tag=""
while IFS= read -r t; do
  is_version_tag "$t" || continue
  commit=$(git rev-list -n 1 "$t")
  if [[ $commit == "$head" || $(git rev-parse -q --verify "$commit^" || true) == "$head" ]]; then
    tag=$t
    break
  fi
done < <(git tag --list 'v*' --contains "$head" --sort=-v:refname)

files=(package.json plugin/.claude-plugin/plugin.json .claude-plugin/marketplace.json)
new_tag=""
if [[ -n $tag ]]; then
  version=${tag#v}
  git checkout -q --detach "$tag"
else
  newest=""
  while IFS= read -r t; do
    if is_version_tag "$t"; then
      newest=$t
      break
    fi
  done < <(git tag --list 'v*' --sort=-v:refname)
  # A repository with no version tag makes its first release from the version of package.json.
  if [[ -n $newest ]]; then
    version=${newest#v}
  else
    version=$(sed -nE 's/^[[:space:]]*"version": "([0-9]+\.[0-9]+\.[0-9]+)".*/\1/p' package.json | head -n 1)
    [[ -n $version ]] || die "no v<major>.<minor>.<patch> tag exists and package.json holds no version; nothing was released"
  fi
  version="${version%.*}.$((${version##*.} + 1))"
  tag="v$version"
  new_tag=1
  # A release card may have set the version already: then every file holds the new version
  # and the checked-out commit is tagged as it is. Otherwise the three files must agree on
  # one older version, and they are edited. That version is often behind the newest tag:
  # the release commit is on the tag only, so the default branch does not follow the tag.
  held=""
  for f in "${files[@]}"; do
    # One version field per file, in any JSON spacing and with any value.
    n=$(grep -o '"version"[[:space:]]*:' "$f" | wc -l) || true
    [[ $n -eq 1 ]] ||
      die "the version edit did not change exactly one line in each of ${files[*]}: $f holds $((n)) version fields; nothing was released"
    held+="$(sed -nE 's/^[[:space:]]*"version": "([^"]*)".*/\1/p' "$f" | tr '\n' ' ')"$'\n'
  done
  held=$(printf '%s' "$held" | sort -u)
  if [[ $held != "$version " ]]; then
    # One value is left when each file holds one version field and the three agree.
    old=${held% }
    [[ $old =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $(printf '%s\n' "$old" "$version" | sort -V | tail -n 1) == "$version" ]] ||
      die "the version edit did not change exactly one line in each of ${files[*]}: they do not agree on one version older than $version; nothing was released"
    for f in "${files[@]}"; do
      sed -E "s/^([[:space:]]*\"version\": \")[0-9]+\.[0-9]+\.[0-9]+(\")/\1$version\2/" "$f" >"${f:?}.release-tmp"
      cat "${f:?}.release-tmp" >"$f"
      rm -f "${f:?}.release-tmp"
    done
    # The commit holds the three version fields and nothing else.
    changed=$(git diff --numstat | awk '{print $1 "/" $2}' | tr '\n' ' ')
    [[ $changed == "1/1 1/1 1/1 " ]] ||
      die "the version edit did not change exactly one line in each of ${files[*]}; nothing was released"
    git commit -q --no-verify -m "Release $version" -- "${files[@]}"
  fi
fi
sha=$(git rev-parse HEAD)

# A release that exists already is kept; only a missing one is built and created.
need_release=1
if [[ -z $new_tag ]] && gh release view "$tag" >/dev/null 2>&1; then
  need_release=""
fi
need_channel=""
if [[ -n ${DEVD_CHANNEL_REPO:-} ]] && ! gh release view "$tag" --repo "$DEVD_CHANNEL_REPO" >/dev/null 2>&1; then
  need_channel=1
fi

sha256_line() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

# The public channel (DEVD_CHANNEL_REPO) gets only the binaries and the installer.
channel_allowed() {
  case "$1" in
    devd-darwin-arm64 | devd-linux-x64 | devd-linux-arm64 | checksums.txt | install.sh) return 0 ;;
    *) return 1 ;;
  esac
}

out="$root/dist/$tag"
assets=(devd-linux-x64 devd-darwin-arm64 devd-linux-arm64)
channel_files=()
if [[ -n $need_release || -n $need_channel ]]; then
  mkdir -p "$out"
  # DEVD_RELEASE_BUILD_CMD names a shell command that builds at "$1", the output path, for the
  # target "$2". A test sets it to a stub; a real release leaves it unset, installs the
  # dependencies of the clone and compiles.
  [[ -n ${DEVD_RELEASE_BUILD_CMD:-} ]] || bun install --frozen-lockfile
  for asset in "${assets[@]}"; do
    target="bun-${asset#devd-}"
    if [[ -n ${DEVD_RELEASE_BUILD_CMD:-} ]]; then
      bash -c "$DEVD_RELEASE_BUILD_CMD" release-build "$out/$asset" "$target"
    else
      bun build --compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv --minify --target="$target" src/cli/main.ts --outfile "$out/$asset"
    fi
  done
  (cd "$out" && for asset in "${assets[@]}"; do sha256_line "$asset"; done >checksums.txt)
  cp "$root/scripts/install.sh" "$out/install.sh"
  if [[ -n $need_channel ]]; then
    channel_files=("$out/devd-darwin-arm64" "$out/devd-linux-x64" "$out/devd-linux-arm64" "$out/checksums.txt" "$out/install.sh")
    # DEVD_CHANNEL_EXTRA_FILE is a test seam: one more file, checked like the others.
    [[ -z ${DEVD_CHANNEL_EXTRA_FILE:-} ]] || channel_files+=("$DEVD_CHANNEL_EXTRA_FILE")
    # The list is checked before the tag: a refusal after it would leave a tag with no release.
    for f in "${channel_files[@]}"; do
      channel_allowed "$(basename "$f")" || die "the channel does not allow $(basename "$f"); nothing was released"
    done
  fi
  [[ $(git rev-parse HEAD) == "$sha" && -z $(git status --porcelain) ]] ||
    die "the checkout changed during the build; nothing was released"
fi

[[ -z $new_tag ]] || git tag -a "$tag" -m "devd $version" "$sha"
# Always pushed: a tag that origin holds is a no-op, and a rerun after a failed push sends it.
git push origin "refs/tags/$tag"
if [[ -n $need_release ]]; then
  gh release create "$tag" "$out/devd-linux-x64" "$out/devd-darwin-arm64" "$out/devd-linux-arm64" "$out/checksums.txt" "$out/install.sh" \
    --verify-tag --prerelease --title "devd $version" --notes "devd $version"
fi
if [[ -n $need_channel ]]; then
  gh release create "$tag" --repo "$DEVD_CHANNEL_REPO" "${channel_files[@]}" \
    --prerelease --title "devd $version" --notes "devd $version"
fi
devd machine sync "$version"
# Every built file is in a release now, and nothing reads the build output again.
rm -rf -- "${out:?}"
printf 'released %s\n' "$tag"
