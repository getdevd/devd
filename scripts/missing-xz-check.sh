#!/usr/bin/env bash
# Real run: on Linux without xz, the install names the missing xz and its package.
#
# usage: scripts/missing-xz-check.sh <out-dir> [--release]
#
# Starts a Debian container with curl, git, tmux and tar but no xz. A fresh user runs
# install.sh against a local release folder, with no plugin. The shellcheck archive is the
# real release from GitHub. The install must fail, name xz and the package xz-utils, and
# leave no devd. After `apt-get install xz-utils` the same install must exit 0 and
# `shellcheck --version` must work.
#
# Without --release the binary is a build of this checkout, and the install.sh of the
# merge base with main runs too: its text must NOT name xz-utils.
# With --release the binary is the installed release (`devd` on PATH), and only the head
# steps run.
#
# Writes <out-dir>/report.txt; its last line is RESULT: PASS or RESULT: FAIL.
set -uo pipefail

out=${1:?usage: missing-xz-check.sh <out-dir> [--release]}
mode=${2:-}
[[ -z $mode || $mode == --release ]] || { echo "unknown option: $mode" >&2; exit 2; }
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
mkdir -p "$out"
out=$(cd "$out" && pwd)
report=$out/report.txt
: >"$report"
say() { printf '%s\n' "$*" | tee -a "$report"; }
fail() { say "FAIL: $*"; say "RESULT: FAIL"; exit 1; }

command -v docker >/dev/null 2>&1 || fail "docker is not installed"

# The binary and the release folder.
mkdir -p "$out/work/rel"
bin=$out/work/devd
if [[ $mode == --release ]]; then
  src=$(command -v devd) || fail "no devd on PATH for --release"
  head=$(git -C "$root" rev-parse HEAD) || fail "could not read HEAD"
  devd release status --project devd --commit "$head" >"$out/work/release-status.log" 2>&1
  held=$?
  [[ $held == 0 ]] || fail "the installed devd does not hold commit $head (devd release status exit $held)"
  say "installed release holds commit $head"
  cp -L "$src" "$bin" || fail "could not copy $src"
else
  (cd "$root" && bash scripts/build-binary.sh "$bin" >"$out/work/build.log" 2>&1) ||
    fail "build failed; see $out/work/build.log"
fi
chmod 755 "$bin"
version=$("$bin" --version | awk 'NR == 1 { print $1 }')
[[ -n $version ]] || fail "the binary prints no version"
case "$(uname -m)" in
  x86_64 | amd64) asset=devd-linux-x64 ;;
  aarch64 | arm64) asset=devd-linux-arm64 ;;
  *) fail "unsupported CPU $(uname -m)" ;;
esac
mkdir -p "$out/work/rel/v$version"
cp "$bin" "$out/work/rel/v$version/$asset"
printf '%s\n' "$version" >"$out/work/rel/latest"
(cd "$out/work/rel/v$version" && sha256sum "$asset" >checksums.txt)
say "binary: version $version, asset $asset, mode ${mode:-head}"

# The install scripts: this checkout's, and the merge base's.
cp "$root/scripts/install.sh" "$out/work/install-head.sh"
if [[ -z $mode ]]; then
  base=$(git -C "$root" merge-base HEAD main 2>/dev/null) || fail "no merge base with main"
  git -C "$root" show "$base:scripts/install.sh" >"$out/work/install-base.sh" ||
    fail "could not read install.sh at $base"
  say "base commit: $base"
fi

# The container image: Debian with curl, git, tmux and tar, and no xz.
image=devd-missing-xz-check
docker build -q -t "$image" - >"$out/work/docker-build.log" 2>&1 <<'DOCKERFILE' ||
FROM debian:stable-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends curl git tmux tar ca-certificates \
    && (dpkg -s xz-utils >/dev/null 2>&1 && apt-get remove -y -qq xz-utils || true) \
    && rm -rf /var/lib/apt/lists/* \
    && ! command -v xz
DOCKERFILE
  fail "image build failed; see $out/work/docker-build.log"

# Runs inside the container as root.
cat >"$out/work/inner.sh" <<'INNER'
#!/bin/bash
set -u
run_install() { # <label> <script> <user>
  local label=$1 script=$2 user=$3 home=/home/$3
  cp "$script" "/tmp/install-$label.sh"
  chmod 755 "/tmp/install-$label.sh"
  runuser -u "$user" -- env -i HOME="$home" PATH=/usr/bin:/bin \
    DEVD_RELEASE_BASE_URL=file:///work/rel DEVD_RELEASE_REPO=local/devd DEVD_SKIP_PLUGIN=1 \
    DEVD_SKIP_SYSTEM_LINK=1 bash "/tmp/install-$label.sh" >"/tmp/install-$label.log" 2>&1
  echo "$label install-exit=$?"
  sed 's/^/  | /' "/tmp/install-$label.log"
}
echo "xz on PATH: $(command -v xz || echo none)"
useradd -m -s /bin/bash h
run_install head /work/install-head.sh h
echo "head devd-installed=$([[ -e /home/h/.local/bin/devd ]] && echo 1 || echo 0)"
if [[ -f /work/install-base.sh ]]; then
  useradd -m -s /bin/bash b
  run_install base /work/install-base.sh b
fi
apt-get update -qq >/dev/null 2>&1
apt-get install -y -qq xz-utils >/tmp/apt.log 2>&1
echo "apt-exit=$?"
run_install head2 /work/install-head.sh h
runuser -u h -- env -i HOME=/home/h PATH=/usr/bin:/bin:/home/h/.local/bin shellcheck --version | sed 's/^/  | /'
echo "shellcheck-exit=${PIPESTATUS[0]}"
INNER

say "container run:"
docker run --rm -v "$out/work:/work:ro" "$image" bash /work/inner.sh >"$out/work/container.log" 2>&1
rc=$?
sed 's/^/  /' "$out/work/container.log" | tee -a "$report"
[[ $rc == 0 ]] || fail "container run exited $rc"

log=$out/work/container.log
grep -qx 'xz on PATH: none' "$log" || fail "the container has xz"
grep -qx 'head install-exit=[1-9][0-9]*' "$log" || fail "the first install did not fail"
sed -n '/^head install-exit=/,/^head devd-installed=/p' "$log" >"$out/work/head-first.txt"
grep -q 'xz-utils' "$out/work/head-first.txt" || fail "the failed install does not name xz-utils"
grep -q 'xz is missing' "$out/work/head-first.txt" || fail "the failed install does not say xz is missing"
grep -qx 'head devd-installed=0' "$log" || fail "devd is installed after the failed install"
if [[ -z $mode ]]; then
  sed -n '/^base install-exit=/,/^apt-exit=/p' "$log" >"$out/work/base.txt"
  grep -qx 'base install-exit=[1-9][0-9]*' "$log" || fail "the base install did not fail, so it proves nothing"
  ! grep -q 'xz-utils' "$out/work/base.txt" || fail "the base install already names xz-utils; the check proves nothing"
fi
grep -qx 'apt-exit=0' "$log" || fail "apt-get install xz-utils failed"
grep -qx 'head2 install-exit=0' "$log" || fail "the install after installing xz-utils did not exit 0"
grep -qx 'shellcheck-exit=0' "$log" || fail "shellcheck --version failed after the install"
say "the install names xz and xz-utils, then succeeds after xz-utils is installed"
say "RESULT: PASS"
