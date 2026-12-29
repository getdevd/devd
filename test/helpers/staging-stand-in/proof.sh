#!/usr/bin/env bash
# Real-CLI proof: the chief of staff alone answers a staging ask. Seeds an isolated store with
# sessions, then drives `src/cli/main.ts` as each session. Usage: staging-stand-in-proof.sh <out-dir>
set -u
root="$(cd "$(dirname "$0")/../../.." && pwd)"
out="${1:?out dir}"
mkdir -p "$out"
home="$(mktemp -d "$out/home.XXXXXX")"
bun "$root/test/helpers/staging-stand-in/seed.fixture.ts" "$home" || exit 1
logs="$home/logs"
d() { # d <session> args...
  local id="$1"
  shift
  HOME="$home" DEVD_SESSION_ID="$id" DEVD_SESSION_SECRET=proof-secret \
    DEVD_VERIFIER_STAGING_SECRET_FILE="$logs" DEVD_VERIFIER_STAGING_PROOF_TOOLS='["log-test"]' \
    PATH="$home/bin:$PATH" bun "$root/src/cli/main.ts" "$@"
  echo "exit=$?"
}
run() {
  echo "\$ [$1] devd ${*:2}"
  d "$@" 2>&1
}
text="Retry to see whether upstream recovered"
cd "$home" || exit 1
idof() { sed -n "s/^$1 \([0-9][0-9]*\)\$/\1/p" | head -1; }
show() { echo "$1"; }
show "\$ [verifier] devd staging failed A-1 attempt.json"
r=$(d verifier staging failed A-1 attempt.json 2>&1); show "$r"; inc1=$(echo "$r" | idof incident)
show "\$ [verifier] devd staging observe A-1 $inc1 log-test matched-log"
r=$(d verifier staging observe A-1 "$inc1" log-test matched-log 2>&1); show "$r"; ev=$(echo "$r" | idof evidence)
run manager tell owner "SUMMARY Staging update" --incident "$inc1" --evidence "$ev" --kind owner-finding
show "\$ [executor] devd ask tl:p Staging failed: may I retry?"
r=$(d executor ask tl:p "Staging failed: may I retry?" 2>&1); show "$r"; ask=$(echo "$r" | sed -n 's/^queued \([0-9]*\);.*/\1/p')
echo "--- refusal: retry without evidence"
run manager tell eng:A-1 "$text" --reply-to "$ask" --incident "$inc1"
echo "--- em answers with the incident and evidence"
run manager tell eng:A-1 "$text" --reply-to "$ask" --incident "$inc1" --evidence "$ev"
echo "--- second incident now exists"
show "\$ [verifier] devd staging failed A-1 attempt.json"
r=$(d verifier staging failed A-1 attempt.json 2>&1); show "$r"; inc2=$(echo "$r" | idof incident)
echo "--- refusal: no incident named"
run manager tell eng:A-1 "$text" --reply-to "$ask"
echo "--- refusal: devd answer with two matching incidents"
run manager answer "$ask" "$text"
echo "--- refusal: incident of an unrelated project"
r=$(bun "$root/test/helpers/staging-stand-in/seed.fixture.ts" "$home" --foreign 2>&1); incz=$(echo "$r" | idof incident)
run manager tell eng:A-1 "$text" --reply-to "$ask" --incident "$incz"
echo "--- refusal: evidence of incident $inc1 cited for incident $inc2"
run manager tell eng:A-1 "$text" --reply-to "$ask" --incident "$inc2" --evidence "$ev"
echo "--- explicit selection of incident $inc1"
run manager tell eng:A-1 "$text" --reply-to "$ask" --incident "$inc1" --evidence "$ev"
echo "--- stored rows"
bun "$root/test/helpers/staging-stand-in/seed.fixture.ts" "$home" --dump
