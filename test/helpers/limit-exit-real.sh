#!/bin/bash
# Runs orphanContainers(1) and stopStacksScript(1) in an ubuntu:26.04 container where `docker`
# ignores SIGTERM. Prints the timeout version and each step's exit code. Exits 1 unless both are 1.
set -u
cd "$(dirname "$0")/../.." || exit 1
IMG=ubuntu:26.04
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
for s in orphanContainers stopStacksScript; do
  bun -e "import { $s } from './src/sessions/worktrees.ts'; process.stdout.write($s(1));" > "$dir/$s.sh" || exit 1
done
printf '#!/bin/sh\ntrap "" TERM\nwhile :; do sleep 1; done\n' > "$dir/docker"
chmod +x "$dir/docker"
docker run --rm -v "$dir:/w:ro" "$IMG" timeout --version | head -1
rc=0
for s in orphanContainers stopStacksScript; do
  docker run --rm -v "$dir:/w:ro" "$IMG" sh -c 'cp /w/docker /usr/local/bin/docker; sh -c "$(cat /w/'"$s"'.sh)" sh /nonexistent'
  e=$?
  echo "$s exit $e"
  [ "$e" -eq 1 ] || rc=1
done
exit $rc
