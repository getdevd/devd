#!/usr/bin/env bash
# Real run: after scripts/install.sh, a new zsh login shell finds `devd`, as on a Mac.
#
# usage: scripts/zsh-path-check.sh <out-dir> [--release]
#
# Starts a Linux container with a real zsh and a user whose login shell is zsh. That user
# runs install.sh against a local release folder, with no plugin, no tools and no system
# link. A new zsh login shell with only the system PATH must then find devd in the
# user's ~/.local/bin and print its version.
#
# Without --release the binary is a build of this checkout, and the check also runs the
# install.sh of the merge base with main: that shell must NOT find devd.
# With --release the binary is the installed release (`devd` on PATH), and only the head
# steps run.
#
# Writes <out-dir>/report.txt; its last line is RESULT: PASS or RESULT: FAIL.
set -uo pipefail

out=${1:?usage: zsh-path-check.sh <out-dir> [--release]}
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
  # The installed release must hold the commit of this checkout; a build of it does not count.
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

# The container image: Debian with zsh and curl.
image=devd-zsh-path-check
docker build -q -t "$image" - >"$out/work/docker-build.log" 2>&1 <<'DOCKERFILE' ||
FROM debian:stable-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends zsh curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
DOCKERFILE
  fail "image build failed; see $out/work/docker-build.log"

# Runs inside the container as root. One fresh user per install script.
cat >"$out/work/inner.sh" <<'INNER'
#!/bin/bash
set -u
# check <label> <install script>: prints "<label> found=<0|1>" and the version when found.
check() {
  local label=$1 script=$2 user=u-$1 home=/home/u-$1
  useradd -m -s /usr/bin/zsh "$user"
  cp "$script" "/tmp/install-$label.sh"
  chmod 755 "/tmp/install-$label.sh"
  runuser -u "$user" -- env -i HOME="$home" SHELL=/usr/bin/zsh PATH=/usr/bin:/bin \
    DEVD_RELEASE_BASE_URL=file:///work/rel DEVD_RELEASE_REPO=local/devd DEVD_SKIP_PLUGIN=1 DEVD_SKIP_TOOLS=1 \
    DEVD_SKIP_SYSTEM_LINK=1 bash "/tmp/install-$label.sh" >"/tmp/install-$label.log" 2>&1
  echo "$label install-exit=$?"
  sed 's/^/  | /' "/tmp/install-$label.log"
  # A new login shell with only the system PATH, the way a new Mac terminal starts.
  local got
  got=$(runuser -u "$user" -- env -i HOME="$home" PATH=/usr/bin:/bin zsh -l -c 'command -v devd && devd --version' 2>&1)
  local rc=$?
  echo "$label shell-exit=$rc"
  printf '%s\n' "$got" | sed 's/^/  | /'
  if [[ $rc == 0 && $(printf '%s\n' "$got" | head -1) == "$home/.local/bin/devd" ]]; then
    echo "$label found=1"
  else
    echo "$label found=0"
  fi
}
check head /work/install-head.sh
[[ ! -f /work/install-base.sh ]] || check base /work/install-base.sh
INNER

say "container run:"
docker run --rm -v "$out/work:/work:ro" "$image" bash /work/inner.sh >"$out/work/container.log" 2>&1
rc=$?
sed 's/^/  /' "$out/work/container.log" | tee -a "$report"
[[ $rc == 0 ]] || fail "container run exited $rc"

grep -qx 'head found=1' "$out/work/container.log" || fail "a new zsh login shell did not find devd after the head install"
version_line=$(grep -A3 '^head shell-exit=0' "$out/work/container.log" | grep -c "^  | $version\$")
[[ $version_line -ge 1 ]] || fail "the shell did not print version $version"
if [[ -z $mode ]]; then
  grep -qx 'base install-exit=0' "$out/work/container.log" || fail "the base install.sh failed, so the base shell proves nothing"
  grep -qx 'base found=0' "$out/work/container.log" ||
    fail "the base install.sh also put devd on the zsh PATH; the check proves nothing"
fi
say "a new zsh login shell finds devd and prints $version"
say "RESULT: PASS"
