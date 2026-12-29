#!/usr/bin/env bash
# The runtime egress check: proves devd talks only to the hosts in docs/network.json.
#
# usage: sudo scripts/e2e/egress/run.sh <out-dir>
#   Run on the disposable test machine after `setup.sh up`. Writes <out-dir>/egress.json
#   (the verdict) and one directory per run inside it, each with its raw logs.
#
# Boundary: every step runs as the user devd-egress (`sudo -u devd-egress`). The user has
# linger on, so its systemd user manager, tmux server, session units and poll units are all
# under its uid, where the nft and audit rules see them; a process tree trace would miss them.
# A step that ran under another uid fails the check. A required step that fails also fails the
# check: coverage that did not run is not a pass.
#
# Environment (all required):
#   DEVD_EGRESS_RELEASE_REPO  owner/name of the public repo whose latest release install.sh
#                             installs (DEVD_RELEASE_REPO); the plugin step is skipped (its version must match the release)
#   DEVD_EGRESS_FORK          owner/name of a public repo (devd-releases) that the test user
#                             clones anonymously
#   DEVD_EGRESS_REPO_DIR      a checkout of this repo (for bun and the e2e scripts)
#   DEVD_EGRESS_SETS          JSON file of the @machines and @deploy-origins sets
# The test user holds no GitHub, Linear or fork-push login. The run needs none.
#
# The whole run must finish within 20 minutes; a longer run fails.
#
# Runs:  main             install.sh from the real release channel, devd init (no tracker), devd repo add (a small local repo),
#                         an anonymous clone of DEVD_EGRESS_FORK, a loopback owner transport and
#                         one poll timer run. It does not cover a session, verify, review,
#                         landing or pmv step, a second poll cycle, the listener run or a
#                         shared-address case.
#        control-poll     (b) the config sets owner_push.transport_url=https://poll-probe.unlisted.test
#                         and the timer starts the poll
#        control-ip       (d) a connect to a fixed IP with no lookup
# Each control must FAIL the check, name its host, and show a connect made under the right
# unit (the poll unit). A control that passes means the check is broken.
set -euo pipefail
run_started=$SECONDS
run_limit_s=1200

user=devd-egress
out=${1:?usage: run.sh <out-dir>}
repo=${DEVD_EGRESS_REPO_DIR:?DEVD_EGRESS_REPO_DIR is not set}
sets_in=${DEVD_EGRESS_SETS:?DEVD_EGRESS_SETS is not set}
fork=${DEVD_EGRESS_FORK:?DEVD_EGRESS_FORK is not set}
: "${DEVD_EGRESS_RELEASE_REPO:?DEVD_EGRESS_RELEASE_REPO is not set}"
keep=/var/lib/devd-egress
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
allow="$repo/docs/network.json"
uid=$(id -u "$user")
mkdir -p "$out"
out=$(cd "$out" && pwd)
steps=$out/steps.jsonl
failed=$out/failed.txt
: >"$steps"
: >"$failed"
chmod 666 "$steps"
sets=$sets_in

stub_port=8099
cur=

# step <name> <command...>: runs one command as the test user, records the uid it ran as, and
# records the step as failed when the command exits non-zero.
step() {
  local name=$1 code=0
  shift
  sudo -u "$user" -H -- env "DEVD_RELEASE_REPO=$DEVD_EGRESS_RELEASE_REPO" \
    "BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS=0" "DEVD_SKIP_PLUGIN=1" "DEVD_SKIP_SYSTEM_LINK=1" \
    "XDG_RUNTIME_DIR=/run/user/$uid" "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus" \
    bash -c '
    printf "{\"step\":\"%s\",\"uid\":%s}\n" "$1" "$(id -u)" >>"$2"
    shift 2
    export PATH="$HOME/.local/bin:$PATH"
    exec "$@"' _ "$name" "$steps" "$@" >"$out/step-$name.log" 2>&1 || code=$?
  if ((code != 0)); then
    echo "$name exited $code (output in step-$name.log)" | tee -a "$failed" >&2
    tail -n 5 "$out/step-$name.log" >&2 || true
  fi
  return 0
}

# user_sh <script>: a shell snippet as the test user, as a step.
user_sh() { step "$1" bash -c "$2"; }

# poll_ts: when the poll service last started (0 before its first run), read from the test
# user's manager. The sampler can miss a 300 ms process, so it is not used to count runs.
poll_ts() {
  sudo -u "$user" -H env "XDG_RUNTIME_DIR=/run/user/$uid" \
    systemctl --user show devd-poll.service -p ExecMainStartTimestampMonotonic --value 2>/dev/null || echo 0
}

# wait_cycles <n> <limit-s>: waits until the poll service has run since start_poll, and records
# a failed step when it did not. One run is all this check covers (n is always 1).
wait_cycles() {
  local limit=$2 waited=0
  while ((waited < limit)); do
    [[ $(poll_ts) != "$poll_base" ]] && return 0
    sleep 2
    waited=$((waited + 2))
  done
  echo "poll timer: no service run in $limit s (state in poll-diag.txt)" | tee -a "$failed" >&2
  sudo -u "$user" -H env "XDG_RUNTIME_DIR=/run/user/$uid" \
    systemctl --user status devd-poll.timer devd-poll.service --no-pager >"$cur/poll-diag.txt" 2>&1 || true
}

# collect_run <dir> <fn>: starts the resolver, probe server and sampler, runs <fn>, stops
# them, and turns the raw logs into the checker's files in <dir>. A collection error is a
# failed step: the run fails closed.
collect_run() {
  local dir=$1 fn=$2 r p s o lost_before lost_after
  cur=$dir
  mkdir -p "$dir"
  : >"$dir/resolver.jsonl"
  : >"$dir/procs.jsonl"
  printf '{"session-probe.unlisted.test":"192.0.2.10","poll-probe.unlisted.test":"192.0.2.11","shared-probe.unlisted.test":"192.0.2.12","listed-probe.test":"192.0.2.12"}\n' >"$dir/fixed.json"
  mark=$(date +%s)
  lost_before=$(auditctl -s | awk '/^lost/ {print $2}')
  bun "$here/resolver.ts" --listen 127.0.0.54 --upstream "$(cat "$keep/upstream")" \
    --log "$dir/resolver.jsonl" --fixed "$dir/fixed.json" &
  r=$!
  bun "$here/probe.ts" 192.0.2.10:443 192.0.2.11:443 192.0.2.12:443 192.0.2.13:80 &
  p=$!
  bun "$here/owner-stub.ts" "$stub_port" &
  o=$!
  bun "$here/sampler.ts" --uid "$uid" --log "$dir/procs.jsonl" &
  s=$!
  sleep 1
  "$fn"
  sleep 2
  kill "$r" "$p" "$s" "$o" 2>/dev/null || true
  wait 2>/dev/null || true
  # Audit never drops a connect silently: a rise in its lost counter fails the run.
  lost_after=$(auditctl -s | awk '/^lost/ {print $2}')
  if [[ -z $lost_before || $lost_before != "$lost_after" ]]; then
    echo "$dir: audit lost events (before ${lost_before:-unknown}, after ${lost_after:-unknown})" | tee -a "$failed" >&2
  fi
  # ausearch reads the start as two arguments in the locale's own date and time formats.
  printf 'ausearch --input-logs -k devd-egress --start %s %s --raw\n' "$(date -d "@$mark" +%x)" "$(date -d "@$mark" +%X)" >"$dir/ausearch.cmd"
  if ! ausearch --input-logs -k devd-egress --start "$(date -d "@$mark" +%x)" "$(date -d "@$mark" +%X)" --raw \
    >"$dir/audit.raw" 2>"$dir/ausearch.err"; then
    echo "$dir: ausearch found no record or failed: $(head -c 200 "$dir/ausearch.err")" | tee -a "$failed" >&2
  fi
  if ! journalctl -k -o short-unix --since "@$mark" >"$dir/kernel.log" 2>/dev/null; then
    echo "$dir: could not read the kernel log" | tee -a "$failed" >&2
  fi
  bun "$here/audit.ts" audit "$dir/audit.raw" >"$dir/connects.jsonl"
  bun "$here/audit.ts" execs "$dir/audit.raw" >"$dir/execs.jsonl"
  bun "$here/audit.ts" dropped "$dir/kernel.log" >"$dir/dropped.jsonl"
  bun "$here/audit.ts" new "$dir/kernel.log" >"$dir/news.jsonl"
}

# prep <owner-url>: sets owner_push.transport_url (the listener starts only when it is set) and a
# short poll interval in the test user's config file, so the timer cycles quickly. The file is
# written directly: `devd config set` accepts only a TL or EM session. Bun caches DNS answers
# in process; the user manager passes a zero TTL to every unit, so each connect has its own
# lookup in the resolver log.
prep() {
  user_sh prep-dns 'systemctl --user set-environment BUN_CONFIG_DNS_TIME_TO_LIVE_SECONDS=0'
  step prep-config bun -e '
    const file = `${process.env.HOME}/.devd/config.json`;
    const config = JSON.parse(await Bun.file(file).text().catch(() => "{}"));
    config.owner_push = { ...config.owner_push, transport_url: process.argv[1] };
    config.tick = { ...config.tick, interval_seconds: 30 };
    await Bun.write(file, JSON.stringify(config, null, 2));' "$1"
}

main_run() {
  # A user left from an earlier run still has its poll units, which would poll that run's owner
  # transport during this one. Stop them first; a user with no units has nothing to stop.
  user_sh reset 'systemctl --user disable --now devd-poll.timer devd-owner-listen.service; systemctl --user stop devd-poll.service; true'
  # A user left from an earlier run holds that run's config, which may point the owner transport at
  # the probe. devd init installs the poll timer, so the loopback stub goes in before it.
  prep "http://127.0.0.1:$stub_port"
  # A real release-channel install: install.sh asks github.com for the latest release of the
  # public repo, downloads the binary, checksums and tool archives, and must succeed.
  step install bash "$repo/scripts/install.sh"
  user_sh git-identity 'git config --global user.name devd-egress && git config --global user.email devd-egress@example.invalid'
  # init asks for a Linear key the test user does not have: it ends in an auth error, which is the
  # stage's last step here, so its exit status is not a failure of the run.
  user_sh init 'devd init </dev/null || true'
  # An anonymous clone of the public repo: no login, so it connects to github.com and ends.
  user_sh clone "git clone --quiet --depth 1 https://github.com/$fork.git \"\$(mktemp -d \"\$HOME/clone.XXXXXX\")\""
  # devd repo add runs the repo's own gate, so it gets a small local repo whose tests pass in
  # seconds. A large fixture suite is not the thing under test.
  step repo-add bash "$here/small-repo.sh"
  prep "http://127.0.0.1:$stub_port"
  step poll-install devd poll --install
  start_poll
  wait_cycles 1 240
}

# The timer is OnBootSec=60 plus OnUnitActiveSec. On a user manager that booted long ago the
# first never fires, and the second needs one earlier run. One start gives it that run; every
# later cycle is the timer's.
start_poll() {
  poll_base=$(poll_ts)
  user_sh poll-start 'systemctl --user start --no-block devd-poll.service'
}

control_poll() {
  prep "https://poll-probe.unlisted.test"
  step poll-install devd poll --install
  start_poll
  wait_cycles 1 120
  sleep 10
}

control_ip() { step control-ip bash -c 'curl -s --max-time 3 http://192.0.2.13/ || true'; }

# plants_run: one planted connect from each of a login shell via sudo, a systemd user unit and a
# tmux child. Each must be in the audit log, or the audit does not see that kind of maker.
plants_run() {
  step plant-sudo bash -c 'curl -s --max-time 3 http://192.0.2.10:443/ || true'
  user_sh plant-unit 'systemd-run --user --wait --collect -q curl -s --max-time 3 http://192.0.2.11:443/ || true'
  user_sh plant-tmux 'tmux -L egress new-session -d "curl -s --max-time 3 http://192.0.2.12:443/; sleep 4" && sleep 6; tmux -L egress kill-server || true'
}

mark=0
collect_run "$out/plants" plants_run
for plant in "192.0.2.10 login shell via sudo" "192.0.2.11 systemd user unit" "192.0.2.12 tmux child"; do
  if ! grep -q "\"addr\":\"${plant%% *}\"" "$out/plants/connects.jsonl"; then
    echo "plant: no audited connect from the ${plant#* }" | tee -a "$failed" >&2
  fi
done
collect_run "$out/main" main_run
collect_run "$out/control-poll" control_poll
collect_run "$out/control-ip" control_ip

status=0
if [[ -s $failed ]]; then
  echo "FAIL a required step failed (see $failed)" >&2
  status=1
fi
bun "$here/check.ts" --run "$out/main" --allowlist "$allow" --sets "$sets" \
  --out "$out/main/report.json" || status=1
# The clone and the release channel are stages the run covers: each connect to the listed host
# must be in the main run.
for pair in "git github.com" "curl github.com"; do
  if ! bun -e 'const [f, tool, host] = process.argv.slice(1); const r = JSON.parse(await Bun.file(f).text()); process.exit(r.seen.some((s) => s.tool === tool && s.host === host) ? 0 : 1)' "$out/main/report.json" ${pair} 2>/dev/null; then
    echo "FAIL the main run has no audited connect of ${pair% *} to ${pair#* }" >&2
    status=1
  fi
done
if ((SECONDS - run_started > run_limit_s)); then
  echo "FAIL the run took more than 20 minutes" >&2
  status=1
fi
if grep -v "\"uid\":$uid}" "$steps" | grep -q .; then
  echo "FAIL a run step ran under another uid" >&2
  status=1
fi
ctl() {
  bun "$here/control.ts" --run "$out/$1" --allowlist "$allow" --sets "$sets" --name "$2" \
    --host "$3" --kind "$4" ${5:+--unit "$5"} ${6:+--also "$6"} || status=1
}
ctl control-poll control-b poll-probe.unlisted.test unlisted poll
ctl control-ip control-d 192.0.2.13 unnamed

bun -e '
  const [out, status] = process.argv.slice(1);
  const main = await Bun.file(`${out}/main/report.json`).json().catch(() => null);
  await Bun.write(`${out}/egress.json`, JSON.stringify({ ok: status === "0", main }, null, 2));' \
  "$out" "$status"
exit "$status"
