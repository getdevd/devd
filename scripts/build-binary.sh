#!/usr/bin/env bash
# The one build entry of the test gate: compiles the devd CLI to <outfile>.
# usage: scripts/build-binary.sh <outfile> [entry]
# When DEVD_BUILD_LOG names a file, one line is appended to it per call, so a test can
# count every build whatever bun path a caller used.
# DEVD_TEST_RUN_BUILD_BUN is the bun to run (default: bun); DEVD_BUILD_FLAGS the flags
# before the entry (default: --compile and the two no-autoload flags).
set -euo pipefail
out=${1:?usage: build-binary.sh <outfile> [entry]}
entry=${2:-src/cli/main.ts}
[[ -z ${DEVD_BUILD_LOG:-} ]] || printf 'build-entry %s %s\n' "$(date +%s%N)" "$out" >>"$DEVD_BUILD_LOG"
# shellcheck disable=SC2086 # the flags are a word list on purpose
exec "${DEVD_TEST_RUN_BUILD_BUN:-bun}" build ${DEVD_BUILD_FLAGS---compile --no-compile-autoload-bunfig --no-compile-autoload-dotenv} "$entry" --outfile "$out"
