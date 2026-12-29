#!/usr/bin/env bash
# Real run: the binary built from a branch starts the EM session in a temporary DEVD_HOME, first
# with operator.enabled true and then with it false, and reads the role text that devd stores.
# usage: evals/chief-of-staff/stored-role-real-run.sh BINARY OUT   (BINARY: scripts/build-binary.sh output)
# PASS needs: with true the stored text holds both forms (the need form and the digest form);
# with false it holds no line of roles/chief-of-staff.md. The real devd home is not touched.
set -u
BIN=${1:?usage: stored-role-real-run.sh BINARY OUT}
OUT=${2:?usage: stored-role-real-run.sh BINARY OUT}
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
BIN=$(realpath "$BIN")
real_home=$HOME
tmp=$(mktemp -d) || exit 2
mkdir -p "$(dirname "$OUT")" "$tmp/bin"
: >"$OUT"
status=0
export CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-$real_home/.claude}"
# shellcheck disable=SC2329 # run by the EXIT trap
cleanup() {
  timeout -k 5 30 "$BIN" stop em --reason "scratch run done" >/dev/null 2>&1 || true
  rm -rf "${tmp:?}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
say() { echo "$*" | tee -a "$OUT"; }
fail() {
  say "FAIL: $1"
  status=1
}
unset DEVD_SESSION_ID DEVD_CARD DEVD_WORKTREE DEVD_WORKTREES DEVD_ROLE DEVD_SESSION_SECRET
ln -s "$BIN" "$tmp/bin/devd"
export PATH="$tmp/bin:$PATH"
say "version: $("$BIN" --version)"
for enabled in true false; do
  home="$tmp/home-$enabled"
  mkdir -p "$home/.devd"
  export HOME="$home" DEVD_HOME="$home/.devd"
  printf '{"claude_model":"claude-sonnet-5-5","operator":{"enabled":%s}}\n' "$enabled" >"$DEVD_HOME/config.json"
  spawned=$(timeout -k 10 120 "$BIN" spawn em 2>&1) || fail "operator.enabled $enabled: spawn em: $spawned"
  say "operator.enabled $enabled: spawn: $spawned"
  stored="$DEVD_HOME/roles/em.md"
  [[ -f $stored ]] || {
    fail "operator.enabled $enabled: no stored role text"
    continue
  }
  say "operator.enabled $enabled: stored role text characters: $(wc -m <"$stored")"
  if [[ $enabled == true ]]; then
    for form in "Needs you: <one plain sentence" "Digest <time>" "Spend today:" "If no answer by"; do
      if grep -qF "$form" "$stored"; then say "holds: $form"; else fail "true: stored text lacks: $form"; fi
    done
  else
    leaked=0
    while IFS= read -r line; do
      if [[ ${#line} -gt 30 ]] && grep -qxF -- "$line" "$stored"; then leaked=$((leaked + 1)); fi
    done <"$root/roles/chief-of-staff.md"
    say "false: lines of roles/chief-of-staff.md in the stored text: $leaked"
    ((leaked == 0)) || fail "false: the stored text holds $leaked lines of the chief of staff role"
  fi
  timeout -k 5 30 "$BIN" stop em --reason "scratch run done" >/dev/null 2>&1 || true
done
say "the run used only its own temporary homes; the real devd home was not touched"
if ((status == 0)); then say "PASS"; else say "FAIL"; fi
exit "$status"
