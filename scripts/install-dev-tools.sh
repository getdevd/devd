#!/usr/bin/env bash
# shellcheck disable=SC2154 # sc_* and gl_* are set by set_tool_pins, read from install.sh
# Installs the native lint tools (shellcheck, gitleaks) from pinned releases, each
# checked against a pinned sha256 before it is unpacked. The pins are in install.sh.
#
# usage: scripts/install-dev-tools.sh
#
# Installs into ${DEVD_TOOLS_BIN:-$HOME/.local/bin}. Needs bash, curl, tar (with xz)
# and sha256sum or shasum.
set -euo pipefail

die() {
  printf 'install-dev-tools.sh: %s\n' "$*" >&2
  exit 1
}

# The pins live in scripts/install.sh, which a release install runs alone. Read them
# from there, so there is one copy.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
pins=$(sed -n '/^# BEGIN tool pins/,/^# END tool pins/p' "$here/install.sh")
[[ -n $pins ]] || die "no tool pins found in $here/install.sh"
eval "$pins"

bin_dir=${DEVD_TOOLS_BIN:-$HOME/.local/bin}
set_tool_pins

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

work=$(mktemp -d "${TMPDIR:-/tmp}/devd-dev-tools.XXXXXX")
trap 'rm -rf -- "${work:?}"' EXIT

# fetch <url> <sha256> <file>
fetch() {
  curl -fsSL "$1" -o "$work/$3" || die "could not download $1"
  local actual
  actual=$(sha256_of "$work/$3")
  [[ $actual == "$2" ]] || die "sha256 mismatch for $1: expected $2, got $actual"
}

mkdir -p "$bin_dir"

fetch "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.${sc_asset}.tar.xz" \
  "$sc_sha" shellcheck.tar.xz
tar -xJf "$work/shellcheck.tar.xz" -C "$work"
install -m 755 "$work/shellcheck-v${SHELLCHECK_VERSION}/shellcheck" "$bin_dir/shellcheck"

fetch "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_${gl_asset}.tar.gz" \
  "$gl_sha" gitleaks.tar.gz
tar -xzf "$work/gitleaks.tar.gz" -C "$work" gitleaks
install -m 755 "$work/gitleaks" "$bin_dir/gitleaks"

printf 'installed shellcheck %s and gitleaks %s in %s\n' "$SHELLCHECK_VERSION" "$GITLEAKS_VERSION" "$bin_dir"
