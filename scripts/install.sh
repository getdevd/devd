#!/usr/bin/env bash
# Installs one devd release: download the binary and checksums.txt, verify sha256,
# put the binary at ~/.devd/bin/<version>/devd, link ~/.local/bin/devd to it, and
# install the devd-next plugin from the devd-next marketplace.
#
# usage: install.sh [<version>]     (without a version, the latest release)
#
# Also installs shellcheck and gitleaks into ~/.local/bin when they are missing, from
# the pinned releases below, each checked against its pinned sha256. Everything is
# downloaded and checked before anything is installed.
#
# Also runs `devd machine sync --local` with the new binary: it installs the disk-cleanup
# script and its cron entries on this machine. A failure of that step is only reported.
#
# Needs only bash, coreutils, awk, tar (with xz), curl, and claude for the plugin. It needs
# no gh, sudo or token. No Homebrew, Python
# or jq.
#
# Environment:
#   DEVD_RELEASE_BASE_URL   file:// or http(s) base; assets are read from
#                           <base>/v<version>/<asset> and the latest version from the text
#                           file <base>/latest. Without it, the assets come from
#                           https://github.com/<repo>/releases/download/v<version>/<asset>
#                           and the latest version from the redirect of
#                           https://github.com/<repo>/releases/latest.
#   DEVD_RELEASE_REPO       GitHub repo of the public release (default: getdevd/devd).
#   DEVD_PLUGIN_MARKETPLACE marketplace source for the plugin (default: the release repo).
#   DEVD_SKIP_PLUGIN=1      install the binary only; skips the Claude CLI check too.
#   DEVD_CLAUDE_CHECK_TIMEOUT  seconds `claude --version` may take (default 10; anything but a positive integer means 10).
#   DEVD_SYSTEM_LINK        the system link (default /usr/local/bin/devd). When it is absent,
#                           it is created as a link to ~/.local/bin/devd. A symlink to
#                           */.devd/bin/*/devd is repointed at the installed version. A symlink
#                           to */.local/bin/devd is left as it is, since that path follows
#                           each install. Any other symlink, a regular file or a directory
#                           stops the install. When the link cannot be written with `sudo -n`,
#                           the install still succeeds and prints the command to run.
#   DEVD_SKIP_SYSTEM_LINK=1 leave the system link alone.
#   DEVD_SYSTEM_LINK_SUDO=1 always use `sudo -n` for the system link (test seam).
#   DEVD_SKIP_TOOLS=1       do not install shellcheck and gitleaks.
#   DEVD_TOOLS_BASE_URL     where the tool releases come from (default https://github.com).
#   DEVD_SHELLCHECK_SHA256, DEVD_GITLEAKS_SHA256
#                           replace a pinned sha256, for a mirror or a test.
set -euo pipefail

die() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

# BEGIN tool pins
# The pinned releases of the native lint tools. scripts/install-dev-tools.sh reads this
# block from here, so the pins have one home. It needs `die`.
SHELLCHECK_VERSION=0.11.0
GITLEAKS_VERSION=8.30.1

# Sets the release asset names and sha256 of this platform: sc_*, gl_*.
set_tool_pins() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64 | Linux-amd64)
      sc_asset=linux.x86_64
      sc_sha=8c3be12b05d5c177a04c29e3c78ce89ac86f1595681cab149b65b97c4e227198
      gl_asset=linux_x64
      gl_sha=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
      ;;
    Linux-aarch64 | Linux-arm64)
      sc_asset=linux.aarch64
      sc_sha=12b331c1d2db6b9eb13cfca64306b1b157a86eb69db83023e261eaa7e7c14588
      gl_asset=linux_arm64
      gl_sha=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
      ;;
    Darwin-arm64)
      sc_asset=darwin.aarch64
      sc_sha=56affdd8de5527894dca6dc3d7e0a99a873b0f004d7aabc30ae407d3f48b0a79
      gl_asset=darwin_arm64
      gl_sha=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5
      ;;
    Darwin-x86_64)
      sc_asset=darwin.x86_64
      sc_sha=3c89db4edcab7cf1c27bff178882e0f6f27f7afdf54e859fa041fca10febe4c6
      gl_asset=darwin_x64
      gl_sha=dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709
      ;;
    *) die "unsupported platform: $(uname -s) $(uname -m)" ;;
  esac
}
# END tool pins

version=${1:-}
[[ -n ${HOME:-} ]] || die "HOME is not set"

repo=${DEVD_RELEASE_REPO:-getdevd/devd}
base_url=${DEVD_RELEASE_BASE_URL:-}
SEMVER='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'

# Sets `version` to the latest release: the text file <base>/latest, or the tag the
# redirect of the public releases/latest page ends in. Uses no token and no API.
resolve_latest() {
  local source text
  if [[ -n $base_url ]]; then
    source="${base_url%/}/latest"
    text=$(curl -fsSL "$source" 2>/dev/null) || text=
    text=${text//[[:space:]]/}
  else
    source="https://github.com/${repo}/releases/latest"
    text=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$source" 2>/dev/null) || text=
    [[ $text == */releases/tag/* ]] || text=
    text=${text##*/}
  fi
  text=${text#v}
  [[ $text =~ $SEMVER ]] || die "could not read the latest version from $source; nothing installed"
  version=$text
}

if [[ -z $version ]]; then
  resolve_latest
fi
[[ $version =~ $SEMVER ]] || die "not a version: $version"

platform() {
  local os arch
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) die "unsupported OS: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die "unsupported CPU: $(uname -m)" ;;
  esac
  printf '%s-%s' "$os" "$arch"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 -r "$1" | awk '{print $1}'
  else
    die "no sha256 tool found (need sha256sum, shasum or openssl)"
  fi
}

system_link=${DEVD_SYSTEM_LINK:-/usr/local/bin/devd}

# Refuses early when the system link is something install.sh must not touch: a regular
# file, a directory, or a symlink that points anywhere but at a devd binary or at
# ~/.local/bin/devd. Nothing there is fine: link_system creates the link.
check_system_link() {
  [[ ${DEVD_SKIP_SYSTEM_LINK:-0} != 1 ]] || return 0
  local what
  if [[ -L $system_link ]]; then
    local to
    to=$(readlink "$system_link")
    case "$to" in
      */.devd/bin/*/devd | */.local/bin/devd) return 0 ;;
    esac
    what="a symlink to $to"
  elif [[ -d $system_link ]]; then
    what="a directory"
  elif [[ -e $system_link ]]; then
    what="a regular file"
  else
    return 0
  fi
  die "$system_link is $what; not touching it. Remove it by hand, then run scripts/install.sh $version again."
}

asset="devd-$(platform)"
staging=$(mktemp -d "${TMPDIR:-/tmp}/devd-install.XXXXXX")
[[ -n $staging && -d $staging ]] || die "could not make a temp directory"
trap 'rm -rf -- "${staging:?}"' EXIT

fetch() {
  if [[ -n $base_url ]]; then
    local name
    for name in "$asset" checksums.txt; do
      curl -fsSL "${base_url%/}/v${version}/${name}" -o "$staging/$name" ||
        die "could not download ${base_url%/}/v${version}/${name}; nothing installed"
    done
  else
    local name url="https://github.com/${repo}/releases/download/v${version}"
    for name in "$asset" checksums.txt; do
      curl -fsSL "$url/$name" -o "$staging/$name" ||
        die "could not download $url/$name; nothing installed"
    done
  fi
}

verify() {
  local expected actual
  expected=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$staging/checksums.txt")
  [[ -n $expected ]] || die "checksums.txt has no entry for $asset; nothing installed"
  actual=$(sha256_of "$staging/$asset")
  [[ $expected == "$actual" ]] ||
    die "sha256 mismatch for $asset: expected $expected, got $actual; nothing installed"
}

install_binary() {
  local dir="$HOME/.devd/bin/$version" got
  chmod 755 "$staging/$asset"
  got=$("$staging/$asset" --version) || die "the downloaded binary does not run on this machine"
  got=${got%%$'\n'*} # line 1 only: line 2 is the build date
  got=${got%% *}      # an older build prints the date on line 1, after the version
  [[ $got == "$version" ]] || die "the downloaded binary reports version $got, expected $version"
  open_store "$staging/$asset"
  lock_install
  mkdir -p "$dir" "$HOME/.local/bin"
  cp "$staging/$asset" "$dir/devd.new"
  mv -f "$dir/devd.new" "$dir/devd"
  ln -sfn "$dir/devd" "$HOME/.local/bin/devd"
  printf 'installed devd %s at %s\nlinked %s\n' "$version" "$dir/devd" "$HOME/.local/bin/devd"
}

# Opens the store once with the new binary, so a schema migration (a new index, for
# example) runs here and not on the first timer-fired poll. A machine with no config has
# no store yet, so nothing is opened there. With a config, a store that cannot be opened
# and migrated fails the install, so the migration never falls on a poll.
# It runs before the binary is copied or linked, so a failed install leaves the old link.
# A failed open puts the first 5 lines of the binary's stderr in the error.
open_store() {
  [ -f "$HOME/.devd/config.json" ] || return 0
  local reason text="could not open the devd store with the new binary; fix it, then run the install again"
  # The binary's stderr goes into the variable, so its reason reaches the error and not the terminal.
  if ! reason=$("$1" events --kind tick.act --since 1m --count 2>&1 >/dev/null); then
    reason=$(printf '%s\n' "$reason" | awk 'NR <= 5')
    [[ -z $reason ]] || text+=$'\n'$reason
    die "$text"
  fi
}

# Creates the system link when it is absent, or repoints devd's own link at this version.
# A link to ~/.local/bin/devd stays: that path follows each install. Plain `ln` when the
# caller can write the directory, `sudo -n` otherwise: never a sudo that could prompt.
link_system() {
  [[ ${DEVD_SKIP_SYSTEM_LINK:-0} != 1 ]] || return 0
  local target="$HOME/.devd/bin/$version/devd" dir flags=-sfn verb=repoint state=stale
  local current="$HOME/.local/bin/devd"
  if [[ -L $system_link ]]; then
    case "$(readlink "$system_link")" in
      */.local/bin/devd) return 0 ;;
    esac
    if [[ $(readlink "$system_link") == "$target" ]]; then
      printf '%s already points at %s\n' "$system_link" "$target"
      return 0
    fi
  else
    target=$current
    flags=-s verb=create state=missing
  fi
  dir=$(dirname "$system_link")
  local ok=1
  if [[ ${DEVD_SYSTEM_LINK_SUDO:-0} != 1 && -w $dir ]]; then
    ln "$flags" "$target" "$system_link" 2>/dev/null || ok=0
  else
    sudo -n ln "$flags" "$target" "$system_link" 2>/dev/null </dev/null || ok=0
  fi
  if [[ $ok != 1 || $(readlink "$system_link" 2>/dev/null || true) != "$target" ]]; then
    printf 'note: could not %s %s on %s; devd %s is installed and ~/.local/bin/devd works (only this link is %s). To add it, run: sudo ln %s %s %s\n' \
      "$verb" "$system_link" "$(uname -n)" "$version" "$state" "$flags" "$target" "$system_link"
    return 0
  fi
  printf 'linked %s -> %s\n' "$system_link" "$target"
}

# Takes the install lock, so one install at a time copies, links and prunes on this machine.
# The lock is released when this script ends. A machine with no `flock` runs unlocked and
# never prunes.
lock_install() {
  mkdir -p "$HOME/.devd/bin"
  command -v flock >/dev/null 2>&1 || return 0
  exec 9>"$HOME/.devd/bin/.lock"
  flock 9
  install_locked=1
}

# Removes each version directory that was installed more than a day ago and that neither
# the user link nor the system link points at. It runs only under the install lock, so no
# other install can link a version while it is removed.
prune_old_versions() {
  [[ ${install_locked:-0} == 1 ]] || return 0
  local dir
  while IFS= read -r dir; do
    # -ef follows the link, so a relative link target counts too.
    [[ $dir/devd -ef $HOME/.local/bin/devd || $dir/devd -ef $system_link ]] && continue
    rm -rf -- "${dir:?}"
  done < <(find "${HOME:?}/.devd/bin" -mindepth 1 -maxdepth 1 -type d -mmin +1440)
}

# Prints the output of `claude --version`; fails when it fails or runs past the deadline.
# Uses `timeout` when there is one. Otherwise it runs the probe in the background, polls
# it with sleep, and ends it at the deadline: TERM, then KILL after 2 s for a probe that
# ignores TERM. Time is counted with $SECONDS, so the deadline holds even when sleep is
# coarse or missing; it can pass by up to one second.
claude_probe() {
  local secs=${DEVD_CLAUDE_CHECK_TIMEOUT:-}
  [[ $secs =~ ^[1-9][0-9]*$ ]] || secs=10
  if command -v timeout >/dev/null 2>&1; then
    timeout -k 2 "$secs" claude --version </dev/null 2>/dev/null
    return
  fi
  local out="$staging/claude-version" pid status=0 start=$SECONDS
  claude --version </dev/null >"$out" 2>/dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if ((SECONDS - start > secs)); then
      kill "$pid" 2>/dev/null || true
      start=$SECONDS
      while kill -0 "$pid" 2>/dev/null && ((SECONDS - start <= 2)); do
        sleep 0.1 2>/dev/null || sleep 1 2>/dev/null || true
      done
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 1
    fi
    sleep 0.1 2>/dev/null || sleep 1 2>/dev/null || true
  done
  wait "$pid" || status=$?
  cat "$out"
  return "$status"
}

# Tools that are not installed yet. A tool on PATH or in ~/.local/bin counts as installed.
missing_tools=()

tool_present() {
  command -v "$1" >/dev/null 2>&1 || [[ -x $HOME/.local/bin/$1 ]]
}

# Downloads, checks and unpacks each missing tool into the staging directory. Installs
# nothing: a failure here leaves the machine as it was.
fetch_tools() {
  if [[ ${DEVD_SKIP_TOOLS:-0} == 1 ]]; then
    printf 'skipped shellcheck and gitleaks (DEVD_SKIP_TOOLS=1)\n'
    return 0
  fi
  local tool
  for tool in shellcheck gitleaks; do
    tool_present "$tool" || missing_tools+=("$tool")
  done
  [[ ${#missing_tools[@]} -gt 0 ]] || return 0
  command -v tar >/dev/null 2>&1 || die "tar is required to install ${missing_tools[*]}; nothing installed"
  set_tool_pins
  local base=${DEVD_TOOLS_BASE_URL:-https://github.com} url sha file actual
  for tool in "${missing_tools[@]}"; do
    if [[ $tool == shellcheck ]]; then
      file=shellcheck.tar.xz
      sha=${DEVD_SHELLCHECK_SHA256:-$sc_sha}
      url="${base%/}/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.${sc_asset}.tar.xz"
    else
      file=gitleaks.tar.gz
      sha=${DEVD_GITLEAKS_SHA256:-$gl_sha}
      url="${base%/}/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_${gl_asset}.tar.gz"
    fi
    curl -fsSL "$url" -o "$staging/$file" || die "could not download $url; nothing installed"
    actual=$(sha256_of "$staging/$file")
    [[ $actual == "$sha" ]] ||
      die "sha256 mismatch for $url: expected $sha, got $actual; nothing installed"
  done
  for tool in "${missing_tools[@]}"; do
    if [[ $tool == shellcheck ]]; then
      if ! tar -xJf "$staging/shellcheck.tar.xz" -C "$staging"; then
        command -v xz >/dev/null 2>&1 ||
          die "xz is missing, and shellcheck needs it to unpack; install the package xz-utils (Debian, Ubuntu) or xz (others), then run this install again; nothing installed"
        die "could not unpack shellcheck; nothing installed"
      fi
      [[ -f $staging/shellcheck-v${SHELLCHECK_VERSION}/shellcheck ]] ||
        die "the shellcheck release holds no shellcheck binary; nothing installed"
    else
      tar -xzf "$staging/gitleaks.tar.gz" -C "$staging" gitleaks ||
        die "could not unpack gitleaks; nothing installed"
    fi
  done
}

install_tools() {
  local tool
  [[ ${#missing_tools[@]} -gt 0 ]] || return 0
  mkdir -p "$HOME/.local/bin"
  for tool in "${missing_tools[@]}"; do
    if [[ $tool == shellcheck ]]; then
      cp "$staging/shellcheck-v${SHELLCHECK_VERSION}/shellcheck" "$HOME/.local/bin/shellcheck"
    else
      cp "$staging/gitleaks" "$HOME/.local/bin/gitleaks"
    fi
    chmod 755 "$HOME/.local/bin/$tool"
    printf 'installed %s at %s\n' "$tool" "$HOME/.local/bin/$tool"
  done
}

read_plugin_version() {
  local plugins
  plugins=$(claude plugin list) || die "could not list installed plugins; run claude plugin list"
  printf '%s\n' "$plugins" | awk '
    # major.minor.patch, each part 0 or 1 to 15 digits with no leading zero.
    function semver(v,    parts, i) {
      if (split(v, parts, ".") != 3) return 0
      for (i = 1; i <= 3; i++)
        if (parts[i] !~ /^(0|[1-9][0-9]*)$/ || length(parts[i]) > 15) return 0
      return 1
    }
    BEGIN { target = "devd-next@devd-next" }
    /^[[:space:]]*❯[[:space:]]/ {
      if (active && fields != 1) bad = 1
      entry = $0
      sub(/^[[:space:]]*❯[[:space:]]+/, "", entry)
      sub(/[[:space:]]+$/, "", entry)
      active = (entry == target)
      if (active) { matches++; fields = 0 }
      next
    }
    /^[[:space:]]*devd-next@devd-next[[:space:]]*$/ { bad = 1; next }
    active && /^[[:space:]]*Version/ {
      fields++
      if ($0 !~ /^[[:space:]]+Version:[[:space:]]*[^[:space:]]/) { bad = 1; next }
      value = $0
      sub(/^[[:space:]]+Version:[[:space:]]*/, "", value)
      sub(/[[:space:]]+$/, "", value)
    }
    END {
      if (active && fields != 1) bad = 1
      if (matches > 1 || bad) exit 1
      if (matches == 1 && !semver(value)) exit 1
      if (matches == 1) print value
    }
  ' || die "could not determine the installed devd-next plugin version; inspect claude plugin list for duplicate entries or a missing or malformed Version field"
}

# Adds the marketplace: up to three tries, with a wait only between a failed try and the
# next one. The add clones over the network, and by now the old marketplace is gone, so one
# short failure must not end the install. The last output line of the third try is the reason.
add_marketplace() {
  local source=$1 wait=${DEVD_MARKETPLACE_RETRY_WAIT:-10} try out reason
  for try in 1 2 3; do
    out=$(claude plugin marketplace add "$source" 2>&1) && return 0
    [[ $try == 3 ]] || sleep "$wait"
  done
  reason=$(printf '%s\n' "$out" | awk 'NF { last = $0 } END { print last }')
  die "could not add the marketplace $source: ${reason:-no output}"
}

install_plugin() {
  if [[ ${DEVD_SKIP_PLUGIN:-0} == 1 ]]; then
    printf 'skipped the plugin (DEVD_SKIP_PLUGIN=1)\n'
    return 0
  fi
  # A wrapper named claude is not the CLI: it must exit 0 and print a version.
  local claude_version
  claude_version=$(claude_probe) && [[ $claude_version =~ [0-9]+\.[0-9]+ ]] ||
    die "the Claude CLI is not installed; run: npm i -g @anthropic-ai/claude-code"
  # The plugin used to be named devd. Claude drops the hooks of a second plugin with the
  # same name, so the old id goes. devd@devd-marketplace belongs to the old system: never touched.
  claude plugin uninstall devd@devd-next >/dev/null 2>&1 || true
  local installed
  installed=$(read_plugin_version) || exit 1
  if [[ $installed == "$version" ]]; then
    printf 'devd-next plugin %s is already installed\n' "$version"
    return 0
  fi
  # The marketplace is read at the release tag, not at the default branch: a later commit
  # on main must not change the plugin version this install gets. A local override
  # (DEVD_PLUGIN_MARKETPLACE) is a path and has no tag.
  local source=${DEVD_PLUGIN_MARKETPLACE:-$repo#v$version}
  if claude plugin marketplace list 2>/dev/null | grep -q 'devd-next'; then
    claude plugin marketplace remove devd-next || die "could not remove the devd-next marketplace"
  fi
  add_marketplace "$source"
  # Removing the marketplace can drop the installed plugin entry: read the state again.
  installed=$(read_plugin_version) || exit 1
  if [[ -n $installed ]]; then
    if ! claude plugin update devd-next@devd-next; then
      # A failed update can drop the entry: install it then, and let the final read decide.
      installed=$(read_plugin_version) || exit 1
      [[ -z $installed ]] || die "could not update the devd-next plugin"
      claude plugin install devd-next@devd-next || true
    fi
  else
    if ! claude plugin install devd-next@devd-next; then
      claude plugin update devd-next@devd-next || die "could not install the devd-next plugin"
    fi
  fi
  installed=$(read_plugin_version) || exit 1
  [[ $installed == "$version" ]] ||
    die "devd-next plugin version mismatch: requested $version, installed ${installed:-none}"
  printf 'installed the devd-next plugin from the devd-next marketplace\n'
}

# Makes a login shell find ~/.local/bin: adds one line to the profile bash reads first.
# A file that already names ~/.local/bin is left as it is, so a second run adds nothing.
ensure_login_path() {
  local profile="$HOME/.profile" f
  if [[ ${SHELL:-} == */zsh || ${SHELL:-} == zsh ]]; then
    # zsh reads none of the bash files; a new Mac terminal runs zsh as a login shell.
    profile="$HOME/.zprofile"
  else
    for f in .bash_profile .bash_login .profile; do
      if [[ -e $HOME/$f ]]; then
        profile="$HOME/$f"
        break
      fi
    done
  fi
  if [[ -f $profile ]] && grep -qF '.local/bin' "$profile"; then
    return 0
  fi
  # shellcheck disable=SC2016  # the line is written as text and expands at login
  printf 'export PATH="$HOME/.local/bin:$PATH"\n' >>"$profile" ||
    { printf 'note: could not write %s; add %s/.local/bin to PATH\n' "$profile" "$HOME"; return 0; }
  printf 'added ~/.local/bin to PATH in %s\n' "$profile"
}

# Installs the disk-cleanup script and its cron entries with the new binary, the same code
# that `devd machine sync` runs. A failure (no crontab, for example) is reported and does
# not fail the install.
install_cleanup() {
  local out
  if out=$("$HOME/.devd/bin/$version/devd" machine sync --local 2>&1); then
    printf 'installed the disk cleanup\n'
  else
    printf 'note: could not install the disk cleanup on %s: %s\n' "$(uname -n)" "$out"
  fi
}

check_system_link
fetch
verify
fetch_tools
install_binary
ensure_login_path
link_system
prune_old_versions
install_tools
install_cleanup
install_plugin

case ":${PATH}:" in
  *":$HOME/.local/bin:"*) ;;
  *) printf 'note: add %s to PATH so sessions and hooks find devd\n' "$HOME/.local/bin" ;;
esac
