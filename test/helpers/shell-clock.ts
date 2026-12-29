import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HEAD = `# $SECONDS keeps time by itself; as a plain variable it moves only when the test says so.
unset SECONDS
SECONDS=0
# Waits, in real time, until the test moves the clock.
__clock_wait() {
  until [ -e "$__clock_gate" ]; do command sleep 0.02; done
}
sleep() {
  __clock_wait
  SECONDS=$((SECONDS + 1))
}
`;

/** Like coreutils `timeout -k <grace> <secs> <command>`, on the fake clock: TERM, then KILL, then 124. */
const TIMEOUT = `timeout() {
  local kill_after=$2 secs=$3 pid status t=0 term_at=-1
  printf '%s\\n' "$*" >> "$__clock_log"
  shift 3
  # Job control puts the command in a group of its own, so the signals reach its descendants.
  set -m
  "$@" &
  pid=$!
  set +m
  # After TERM the loop runs until the whole group is gone, not only its leader.
  while kill -0 "$pid" 2>/dev/null || { [ "$term_at" -ge 0 ] && kill -0 -- "-$pid" 2>/dev/null; }; do
    __clock_wait
    command sleep 0.02
    t=$((t + 1))
    if [ "$term_at" -lt 0 ] && [ "$t" -gt "$secs" ]; then
      kill -TERM -- "-$pid" 2>/dev/null
      term_at=$t
    elif [ "$term_at" -ge 0 ] && [ "$t" -gt $((term_at + kill_after)) ]; then
      kill -KILL -- "-$pid" 2>/dev/null
    fi
  done
  wait "$pid"
  status=$?
  if [ "$term_at" -ge 0 ]; then return 124; fi
  return "$status"
}
`;

/**
 * A fake clock for a bash script that counts its own time with `$SECONDS` and `sleep`, or
 * with `timeout -k <s> <secs> <command>`. `$SECONDS` is made a plain variable, so real time
 * does not move it. The file it writes is for the script's BASH_ENV,
 * so the script's own shell defines `sleep` (and `timeout`, with `{ timeout: true }`) as
 * functions before it runs; without `timeout` the script takes its no-timeout path.
 *
 * Time moves only after the test calls `advance()`: until then each call waits, in real
 * time and outside the script's own clock, and the script sees no time pass. After it,
 * every call to `sleep` moves `$SECONDS` on by one second, and `timeout` counts one second
 * for each look at its child. A deadline of N seconds passes after N+1 looks and the test
 * never waits for it. A test starts the script, waits until the child under test has
 * started, then calls `advance()`. The real `sleep` must be on the script's PATH: the
 * pause between looks uses it. `calls()` is the arguments of each `timeout` call.
 */
export function shellClock(dir: string, opts: { readonly timeout: boolean }) {
  const gate = join(dir, "clock-gate");
  const log = join(dir, "clock-calls");
  const script = join(dir, "clock.sh");
  writeFileSync(
    script,
    `__clock_gate='${gate}'\n__clock_log='${log}'\n${HEAD}${opts.timeout ? TIMEOUT : ""}`,
  );
  return {
    /** The value for the script's BASH_ENV. */
    bashEnv: script,
    /** Lets time pass. */
    advance: () => writeFileSync(gate, ""),
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((l) => l !== "")
        : [],
  };
}
