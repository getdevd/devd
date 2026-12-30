#!/bin/bash
# Runs orphanContainers(1) and stopStacksScript(1) in an ubuntu:26.04 container where `docker`
# ignores SIGTERM and has a child of its own. Prints the timeout version and each step's exit code,
# and "no process left" for a step when no process of it is alive after the limit. Exits 1 unless
# both steps exit 1 and leave nothing.
set -u
cd "$(dirname "$0")/../.." || exit 1
IMG=ubuntu:26.04
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
for s in orphanContainers stopStacksScript; do
  bun -e "import { $s } from './src/sessions/worktrees.ts'; process.stdout.write($s(1));" > "$dir/$s.sh" || exit 1
done
printf '#!/bin/sh\ntrap "" TERM\necho $$ >> /tmp/pids\nsleep 300 &\necho $! >> /tmp/pids\nwait\n' > "$dir/docker"
cat > "$dir/check.sh" <<'EOS'
# Each recorded pid must be gone, or a zombie that nobody reaped yet.
[ -s /tmp/pids ] || { echo "no docker call ran"; exit 1; }
left=
while read -r p; do
  st=$(sed -n 's/^State:[[:space:]]*\(.\).*/\1/p' "/proc/$p/status" 2>/dev/null)
  case "$st" in ""|Z) ;; *) left="$left $p";; esac
done < /tmp/pids
[ -z "$left" ] || { echo "process left:$left"; exit 1; }
EOS
chmod +x "$dir/docker"
docker run --rm -v "$dir:/w:ro" "$IMG" timeout --version | head -1
rc=0
for s in orphanContainers stopStacksScript; do
  docker run --rm -v "$dir:/w:ro" "$IMG" sh -c 'cp /w/docker /usr/local/bin/docker; sh -c "$(cat /w/'"$s"'.sh)" sh /nonexistent; e=$?; echo "'"$s"' exit $e"; sh /w/check.sh && echo "no process left" || exit 3; exit $e'
  e=$?
  [ "$e" -eq 1 ] || rc=1
done
exit $rc
