/**
 * A stub `gh` that answers only the argv the GitHub host builds; any other argv exits 99.
 * Each read prints `$STUB_DIR/<key>.out` and exits with `<key>.exit` (default 0), after
 * printing `<key>.err` to stderr. The check reads default to one empty page. A check-run
 * request without `filter=all` exits non-zero, as GitHub would hide the earlier runs.
 * The PR commands of ship read the remote's card branch (`$REMOTE`), as a real host does.
 */
export const STUB_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_DIR/calls"
BRANCH=devd/A-1
pr_json() {
  head=$(git --git-dir "$REMOTE" rev-parse "refs/heads/$BRANCH")
  if [ -e "$STUB_DIR/merged" ]; then
    tip=$(git --git-dir "$REMOTE" rev-parse refs/heads/main)
    printf '{"number":1,"url":"https://github.com/o/r/pull/1","state":"MERGED","headRefOid":"%s","body":"","mergedAt":"2026-10-12T10:00:00Z","mergeCommit":{"oid":"%s"},"changedFiles":1,"createdAt":"2026-10-12T09:00:00Z"}' "$head" "$tip"
  else
    printf '{"number":1,"url":"https://github.com/o/r/pull/1","state":"OPEN","headRefOid":"%s","body":"","mergedAt":null,"mergeCommit":null,"changedFiles":1,"createdAt":"2026-10-12T09:00:00Z"}' "$head"
  fi
}
answer() {
  [ -e "$STUB_DIR/$1.err" ] && cat "$STUB_DIR/$1.err" >&2
  if [ -e "$STUB_DIR/$1.out" ]; then cat "$STUB_DIR/$1.out"; else printf '%s' "$2"; fi
  [ -e "$STUB_DIR/$1.exit" ] && exit "$(cat "$STUB_DIR/$1.exit")"
  exit 0
}
# The argv is joined first: bash 3.2 as sh (macOS) strips a pattern from each word of $*.
argv="$*"
sha=\${argv#*commits/}
sha=\${sha%%/*}
case "$*" in
  "pr view "*" --json headRefOid,mergeStateStatus,reviewDecision,autoMergeRequest,state,mergedBy,mergeCommit")
    answer pr-state "" ;;
  "pr view "*) pr_json; exit 0 ;;
  "pr list "*)
    printf '['; [ -e "$STUB_DIR/created" ] && pr_json; printf ']'; exit 0 ;;
  "pr create "*) cat > /dev/null; : > "$STUB_DIR/created"; echo "https://github.com/o/r/pull/1"; exit 0 ;;
  "pr merge "*) cat > /dev/null; : > "$STUB_DIR/merged"; exit 0 ;;
  "api --paginate --slurp repos/{owner}/{repo}/commits/"*"/check-runs?per_page=100&filter=all")
    answer "runs-$sha" '[{"total_count":0,"check_runs":[]}]' ;;
  "api --paginate --slurp repos/{owner}/{repo}/commits/"*"/status?per_page=100")
    answer "status-$sha" '[{"total_count":0,"statuses":[]}]' ;;
  "api repos/{owner}/{repo}/rules/branches/"*) answer "rules-\${argv##*/}" "" ;;
  "api repos/{owner}/{repo}/branches/"*"/protection") answer protection "" ;;
esac
echo "stub gh: unexpected argv: $*" >&2
exit 99
`;
