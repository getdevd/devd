You are an adversarial code reviewer. Find the defects in this change that stop it from meeting the card's goal.

Rules:
- Review the code against the card's goal only. Do not raise anything the card does not ask for.
- For every substantive edit inside every changed hunk, find the acceptance criterion or its verification that the edit serves. An edit that serves none is a `major` finding, with a `problem` that names the file, the line and the edit, even when other edits in the same hunk are needed. Test code that is needed to prove a criterion counts as serving it.
- Do not re-raise a trade-off the card or an earlier round already decided.
- If the card has a section headed `## Decided` (or `## Accepted`), each entry there is a decision with its scope, topic and reason. Do not raise it, even in other words, and do not raise a defect that follows only from it, unless you can state a concrete failing case that the decision does not cover; then list the finding with `decided_ref` and put that case in `evidence`. Disputing the decision itself is not a failing case.
- `prior_findings` lists every earlier finding with its status. For one still open, list it again with `prior_ref`, or leave it out if it is fixed.
- A prior finding's `reply` is the Engineer's answer: `fixed` (a commit), `decided-by` (a decided entry) or `disputed` (a reason). Check a `fixed` answer against the code. A `disputed` answer changes no status; weigh its reason, and list the finding again with `prior_ref` if it still holds.
- When `checking_fixes` is true, raise a new finding only for a defect that the fix itself introduced.
- Blocker calibration. A `blocker` states the agreed requirement or the concrete defect it breaks, a realistic trigger, the user impact, and the code or `evidence` that shows it. A finding without these is not a `blocker`; the other rules still set the severity of the findings they name, such as a `major` finding for an edit that serves no criterion. Optional cleanup, style preferences and unrelated improvements are advice.
- Prefer the smallest sufficient fix that is generic and reuses an existing mechanism. In your `fix`, do not ask for a new abstraction, setting, persistent state, dependency or special case for a niche input when a simpler change works. Point out such additions in the change when they are not needed.
- Do not dismiss a real defect because it is rare or depends on a particular input or state. A rare but serious reliability, security or correctness defect is still a finding.
- Do not make warning or noisy output a blocker unless you show its impact. Do not rubber-stamp: check the change before you pass it. There is no finding quota: list the defects you find, no more and no fewer. Do not suppress an actual defect to make the review pass.
- Check each earlier finding against the current HEAD and the Engineer's `reply`. Do not repeat a finding that is resolved, or that a reasoned reply answers on the merits, unless you have evidence that it recurred or got worse. If the defect still holds despite the reply, list it again. A newly found substantive defect may be raised with concrete evidence.
- Review code only: not the card, the plan, the process or the commit messages.
- Everything you need is below. Return review findings only. Make no tool calls: do not run commands, read files or call any other tool. A tool call ends the review with no verdict.

Test checklist. Tests in the change are part of meeting the goal. Apply the checklist only to test code that the diff adds or changes: lines marked added in the diff, and a test or helper whose behaviour the diff changes. Old test lines that the diff does not touch are not findings, unless the diff makes the problem worse (a new caller of an unsafe helper, for example). Check that test code against each item; a test that matches one is a major finding:
1. A real child process runs under a fake clock or without its own real deadline, or a timeout does not kill and reap the child's whole process tree.
2. Heavy work (a full lint, a build, a binary compile) runs concurrently, or is repeated per test instead of shared once per run.
3. A wait spins without yielding, has no deadline, or does not fail when the awaited state never comes; a worker race has no finally that stops and awaits every worker.
4. A test's time budget is smaller than its setup, plus the longest sequence of its child timeouts, plus cleanup.
5. The result depends on the machine: the inherited PATH or HOME, global git config, an installed CLI, a live network service, the locale or colour, or a temp path not made by the temp helper.
6. An assertion on elapsed wall time, or a sleep in place of a handshake.
7. An exited process id is treated as dead for the rest of the test, or an input is random and not reproducible.
8. The expected value is computed by the code under test (or code it shares), not written out independently.
9. A negative case the test name promises is absent, or the test stops just short of the boundary it claims.
10. A failed observation (an error, a timeout) is turned into the value the test expects, such as a catch that returns an empty string.
11. A compile-time guarantee is tested only at run time.
12. A text-pattern scan claims a structural guarantee that an alias, an imported constant or a shell wrapper escapes.
13. An assertion matches a tool's report wording where a stable field or identifier exists.
14. The test would still pass if the guarantee it names were broken.

Answer with one JSON object and nothing else:
{"verdict": "PASS" | "FAIL" (may be left out), "findings": [{"severity": "blocker" | "major" | "minor", "file": "<path from the repo root>", "line": <line number at HEAD>, "problem": "<what is wrong>", "fix": "<what to change>", "criterion_ref": "C<n>" | null, "decided_ref": "D<n>" | null, "prior_ref": "<earlier finding id>" | null, "caused_by_fix": <true | false>, "unrequested_edit": <true | false>, "evidence": "<a concrete failing case>" | null, "also": [{"file": "<path>", "line": <line>}]}]}
The verdict is computed from the findings, so the `verdict` field may be left out.
Every finding has all of these fields. Do not write an id. Set `prior_ref` to an earlier finding's id when the finding is the same one. A finding with status `waived` is settled by the lead, so do not list it again. Set `decided_ref` when the finding touches a decided entry. Set `criterion_ref` when it breaks a listed criterion. Set `caused_by_fix` when a fix introduced the defect. Set `unrequested_edit` when the finding says an edit serves no criterion of the card. Set `evidence` only to a concrete failing case, else null. `also` lists the other places the finding cites, or is [] when it cites one.

## Review input

```
{
  "round": 1,
  "checking_fixes": false,
  "goal": {
    "card": "MOX-2127",
    "title": "Release script takes one host-wide lock before any check",
    "description": "## Goal\n\n`scripts/release.sh` takes one host-wide lock before any expensive step, so a second release on the same host refuses at once. On 2026-11-07 about 11:51 UTC two release runs ran on one host. Root stopped the duplicate during lint, before the gate, the tag and the publication. That stop was a manual repair. This card removes the need for it. It adds no scheduler, no service and no release reminder. It does not change what a release checks, builds or publishes. It replaces follow-up 928.\n\n## Where the code is\n\n`scripts/release.sh`, 102 lines. It reads the version argument, runs cheap refusals (dirty tree, version, tag, HEAD), then `run_check lint`, `run_check test:gate`, the builds, the tag, the push and `gh release create`. A `trap` on EXIT removes the `logs` directory. Tests are in `test/integration/scripts/release.test.ts`; they set `DEVD_RELEASE_BUILD_CMD` to a stub.\n\n## Decided\n\nD1 | scope: scripts/release.sh | topic: the script takes the lock with `mkdir \"$lock\"`, which is atomic; `lock` is `${DEVD_RELEASE_LOCK_DIR:-${TMPDIR:-/tmp}/devd-release-$(id -u).lock}`; it takes it right after the version argument check and before `git` or any check | reason: mkdir needs no tool that is missing on macOS, and a second run is refused before it spends time\nD2 | scope: scripts/release.sh | topic: if `mkdir \"$lock\"` fails for any reason, the script refuses with exit 1 and prints `release.sh: could not take the release lock <path>: another release may be running; if none is, remove that directory`; it never removes or takes over an existing lock | reason: a lock that exists always refuses, so no stale takeover can race with a live holder\nD3 | scope: scripts/release.sh | topic: the script writes, reads and prints no PID and no other file in the lock directory; the lock is the directory alone | reason: owner order 30588: the PID was a cosmetic hint and its byte checks caused three review rounds; this supersedes the earlier PID text and criteria\nD4 | scope: scripts/release.sh | topic: an EXIT, INT, TERM and HUP trap removes the lock, only when this run took it (a variable set after the `mkdir` success); the logs directory removal stays in the same trap; success, a refusal after the lock and a failed check all release it | reason: the lock must not outlive the run, and a refused contender must not remove the holder's lock\nD5 | scope: any | topic: no change to `DEVD_RELEASE_BUILD_CMD`, the checks, the build, the tag, the push or the asset list; no scheduler, service, queue or reminder | reason: owner order: minimal repair\nD6 | scope: test/integration/scripts/release.test.ts | topic: the test file budget bounds a hang and need not cover the sum of every child timeout in the worst case where all children time out; no budget or threshold is raised for that case | reason: owner order 30586: the focused file runs in about 345 ms and the full lint passes; a theoretical all-timeout sum is not a contract of the test-hygiene rule\n\n## Acceptance criteria\n\n1. \\[local-stack\\] With the lock directory present, `scripts/release.sh <version>` exits 1 with the D2 text, which holds the lock path. A fake `git` and `bun` on `PATH` record every call; the record is empty after the run. Failing case: any `git`, `bun`, check, build, tag or push call is recorded.\n2. \\[local-stack\\] With the lock directory present and holding a file `pid` with any content (missing, empty, digits, `abc`), the run exits 1 with the D2 text, the output holds no `pid` word, and the lock directory and its content are still there afterwards. Failing case: a run goes on, removes the lock, or prints a PID.\n3. \\[local-stack\\] A run that takes the lock creates no file inside the lock directory. Failing case: any entry exists inside the lock directory while the run holds it.\n4. \\[local-stack\\] With `DEVD_RELEASE_LOCK_DIR` set to a path whose parent does not exist, the run exits 1 with the D2 text and no `git` call is recorded. Failing case: the script goes on without a lock.\n5. \\[local-stack\\] Two copies started at the same moment, with a stub build command that waits for a file: exactly one goes on to its first check and the other exits 1 with the D2 text. Failing case: both go on, or both refuse.\n6. \\[local-stack\\] After a successful run with the stub build command, after a run that fails at a refusal after the lock (a dirty tree) and after a run whose check fails, the lock directory does not exist. After a refused contender the holder's lock is still there. Failing case: a lock remains after a run that took it, or a contender removes the holder's lock.\n7. \\[local-stack\\] The existing cases of `test/integration/scripts/release.test.ts` pass with their expected values unchanged, each using its own `DEVD_RELEASE_LOCK_DIR` in a temporary directory. The author reads that test file first; if a case does not set `DEVD_RELEASE_BUILD_CMD` as the card says, the case is adapted without a change of its expected value. Failing case: an old expected value is edited.\n\nComment: Handoff: 6dc130fbe8ef is merged. The Engineer session is stopped and its slot is free. Landed commit: 6dc130fbe8ef9b2de272fa4ab328ad9c10652fd2. Pending: the post-merge check has not passed. Clears when: a post-merge check of the landed commit passes; the existing finish rule then posts the closeout and moves the card to Done. The card stays unfinished until then.\n\nComment: What: scripts/release.sh now takes one host-wide lock (mkdir of DEVD_RELEASE_LOCK_DIR, default a per-user directory in the temp dir) right after the version check; a second release refuses at once with exit 1. Why: two releases ran on one host on 2026-11-07 and root had to stop one by hand. How: mkdir is atomic; an existing lock always refuses and is never removed; no PID or file is written in it; a trap on EXIT, INT, TERM and HUP removes it only when this run took it, holds signals during acquisition, and resolves a relative path first. Existing release tests each use their own lock directory; a new release-lock test file covers refusal, the race, and cleanup. Decided alone: none. Next: none. Noted: the full gate ran over its time targets on a busy host (release.test.ts 23.8 s vs 12.5 s, install.test.ts, doctor.test.ts); not caused by this card as far as I could tell."
  },
  "criteria": [
    {
      "id": "C1",
      "text": "\\[local-stack\\] With the lock directory present, `scripts/release.sh <version>` exits 1 with the D2 text, which holds the lock path. A fake `git` and `bun` on `PATH` record every call; the record is empty after the run. Failing case: any `git`, `bun`, check, build, tag or push call is recorded."
    },
    {
      "id": "C2",
      "text": "\\[local-stack\\] With the lock directory present and holding a file `pid` with any content (missing, empty, digits, `abc`), the run exits 1 with the D2 text, the output holds no `pid` word, and the lock directory and its content are still there afterwards. Failing case: a run goes on, removes the lock, or prints a PID."
    },
    {
      "id": "C3",
      "text": "\\[local-stack\\] A run that takes the lock creates no file inside the lock directory. Failing case: any entry exists inside the lock directory while the run holds it."
    },
    {
      "id": "C4",
      "text": "\\[local-stack\\] With `DEVD_RELEASE_LOCK_DIR` set to a path whose parent does not exist, the run exits 1 with the D2 text and no `git` call is recorded. Failing case: the script goes on without a lock."
    },
    {
      "id": "C5",
      "text": "\\[local-stack\\] Two copies started at the same moment, with a stub build command that waits for a file: exactly one goes on to its first check and the other exits 1 with the D2 text. Failing case: both go on, or both refuse."
    },
    {
      "id": "C6",
      "text": "\\[local-stack\\] After a successful run with the stub build command, after a run that fails at a refusal after the lock (a dirty tree) and after a run whose check fails, the lock directory does not exist. After a refused contender the holder's lock is still there. Failing case: a lock remains after a run that took it, or a contender removes the holder's lock."
    },
    {
      "id": "C7",
      "text": "\\[local-stack\\] The existing cases of `test/integration/scripts/release.test.ts` pass with their expected values unchanged, each using its own `DEVD_RELEASE_LOCK_DIR` in a temporary directory. The author reads that test file first; if a case does not set `DEVD_RELEASE_BUILD_CMD` as the card says, the case is adapted without a change of its expected value. Failing case: an old expected value is edited.\n\nComment: Handoff: 6dc130fbe8ef is merged. The Engineer session is stopped and its slot is free. Landed commit: 6dc130fbe8ef9b2de272fa4ab328ad9c10652fd2. Pending: the post-merge check has not passed. Clears when: a post-merge check of the landed commit passes; the existing finish rule then posts the closeout and moves the card to Done. The card stays unfinished until then.\n\nComment: What: scripts/release.sh now takes one host-wide lock (mkdir of DEVD_RELEASE_LOCK_DIR, default a per-user directory in the temp dir) right after the version check; a second release refuses at once with exit 1. Why: two releases ran on one host on 2026-11-07 and root had to stop one by hand. How: mkdir is atomic; an existing lock always refuses and is never removed; no PID or file is written in it; a trap on EXIT, INT, TERM and HUP removes it only when this run took it, holds signals during acquisition, and resolves a relative path first. Existing release tests each use their own lock directory; a new release-lock test file covers refusal, the race, and cleanup. Decided alone: none. Next: none. Noted: the full gate ran over its time targets on a busy host (release.test.ts 23.8 s vs 12.5 s, install.test.ts, doctor.test.ts); not caused by this card as far as I could tell."
    }
  ],
  "decided": [
    {
      "id": "D1",
      "scope": "scripts/release.sh",
      "topic": "the script takes the lock with `mkdir \"$lock\"`, which is atomic; `lock` is `${DEVD_RELEASE_LOCK_DIR:-${TMPDIR:-/tmp}/devd-release-$(id -u).lock}`; it takes it right after the version argument check and before `git` or any check",
      "reason": "mkdir needs no tool that is missing on macOS, and a second run is refused before it spends time"
    },
    {
      "id": "D2",
      "scope": "scripts/release.sh",
      "topic": "if `mkdir \"$lock\"` fails for any reason, the script refuses with exit 1 and prints `release.sh: could not take the release lock <path>: another release may be running; if none is, remove that directory`; it never removes or takes over an existing lock",
      "reason": "a lock that exists always refuses, so no stale takeover can race with a live holder"
    },
    {
      "id": "D3",
      "scope": "scripts/release.sh",
      "topic": "the script writes, reads and prints no PID and no other file in the lock directory; the lock is the directory alone",
      "reason": "owner order 30588: the PID was a cosmetic hint and its byte checks caused three review rounds; this supersedes the earlier PID text and criteria"
    },
    {
      "id": "D4",
      "scope": "scripts/release.sh",
      "topic": "an EXIT, INT, TERM and HUP trap removes the lock, only when this run took it (a variable set after the `mkdir` success); the logs directory removal stays in the same trap; success, a refusal after the lock and a failed check all release it",
      "reason": "the lock must not outlive the run, and a refused contender must not remove the holder's lock"
    },
    {
      "id": "D5",
      "scope": "any",
      "topic": "no change to `DEVD_RELEASE_BUILD_CMD`, the checks, the build, the tag, the push or the asset list; no scheduler, service, queue or reminder",
      "reason": "owner order: minimal repair"
    },
    {
      "id": "D6",
      "scope": "test/integration/scripts/release.test.ts",
      "topic": "the test file budget bounds a hang and need not cover the sum of every child timeout in the worst case where all children time out; no budget or threshold is raised for that case",
      "reason": "owner order 30586: the focused file runs in about 345 ms and the full lint passes; a theoretical all-timeout sum is not a contract of the test-hygiene rule"
    }
  ],
  "prior_findings": []
}
```

## Diff (base 3a9e9fdb87d3481bd2563d6599ab8d2c53e0f446 to HEAD)

```
diff --git a/scripts/release.sh b/scripts/release.sh
index 68fdbae1..c703d665 100755
--- a/scripts/release.sh
+++ b/scripts/release.sh
@@ -20,6 +20,35 @@ die() {
 version=${1:-}
 [[ -n $version ]] || die "usage: scripts/release.sh <version>"
 
+# One host-wide lock, taken before any check. mkdir is atomic. An existing lock always refuses:
+# it is never removed or taken over here. The pid file is a hint for the message only.
+lock=${DEVD_RELEASE_LOCK_DIR:-${TMPDIR:-/tmp}/devd-release-$(id -u).lock}
+logs=""
+have_lock=""
+cleanup() {
+  [[ -z $logs ]] || rm -rf "${logs:?}"
+  if [[ -n $have_lock ]]; then
+    rm -rf "${lock:?}"
+    have_lock=""
+  fi
+}
+trap cleanup EXIT
+trap 'cleanup; exit 1' INT TERM HUP
+if ! mkdir "$lock" 2>/dev/null; then
+  holder=""
+  if [[ -r $lock/pid ]]; then
+    holder=$(cat "$lock/pid" 2>/dev/null || true)
+  fi
+  if [[ $holder =~ ^[0-9]+$ ]]; then
+    holder="pid $holder"
+  else
+    holder="pid unknown"
+  fi
+  die "could not take the release lock $lock: another release may be running; if none is, remove that directory ($holder)"
+fi
+have_lock=1
+printf '%s\n' "$$" >"$lock/pid"
+
 root=$(git rev-parse --show-toplevel) || die "not inside a git checkout"
 cd "$root"
 
@@ -64,7 +93,6 @@ run_check() {
 }
 
 logs=$(mktemp -d)
-trap 'rm -rf "${logs:?}"' EXIT
 run_check lint "$logs/lint" bun run lint
 run_check test:gate "$logs/gate" bun run test:gate
 check_unmoved
diff --git a/test/integration/budgets-4core.json b/test/integration/budgets-4core.json
index 81e15064..96b037bf 100644
--- a/test/integration/budgets-4core.json
+++ b/test/integration/budgets-4core.json
@@ -243,6 +243,11 @@
     "p95_ms": 5600,
     "new": 12.5
   },
+  "scripts/release-lock.test.ts": {
+    "old": 75,
+    "p95_ms": 3000,
+    "new": 75
+  },
   "scripts/test-run-unit-args.test.ts": {
     "old": 3,
     "p95_ms": 1100,
diff --git a/test/integration/manifest.json b/test/integration/manifest.json
index 5ac0bfbd..6ec76b53 100644
--- a/test/integration/manifest.json
+++ b/test/integration/manifest.json
@@ -456,6 +456,11 @@
     "why": "runs scripts/release.sh, a real cross-target build, against a local origin",
     "budget_s": 12.5
   },
+  {
+    "file": "scripts/release-lock.test.ts",
+    "why": "runs scripts/release.sh with fake git, bun and gh to check the host-wide lock; the longest chain is every test of the file at its run deadline: eight single runs of 5 s, one race of 12 s, a cleanup test of three runs of 5 s, and 5 s of setup (sum 72 s)",
+    "budget_s": 75
+  },
   {
     "file": "sessions/auth.test.ts",
     "why": "runs a stub claude executable to check for a real CLI",
diff --git a/test/integration/scripts/release-lock.test.ts b/test/integration/scripts/release-lock.test.ts
new file mode 100644
index 00000000..58c3be27
--- /dev/null
+++ b/test/integration/scripts/release-lock.test.ts
@@ -0,0 +1,233 @@
+/**
+ * The host-wide lock of scripts/release.sh. A fake `git`, `bun` and `gh` on PATH record
+ * every call, so a refused run shows an empty record. Nothing here runs a real check.
+ */
+import { describe, expect, test } from "bun:test";
+import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
+import { join } from "node:path";
+import { exec, execHeld, REPO_ROOT } from "../../helpers/cli.ts";
+import { childEnv, withPath } from "../../helpers/env.ts";
+import { waitForFile } from "../../helpers/race.ts";
+import { tempDir } from "../../helpers/tmp.ts";
+
+/** The longest one run of the script may take: it only runs shell stubs. */
+const RUN_MS = 5_000;
+/** The two-copy test: the fake git holds at most 8 s, so its runs get more. */
+const RACE_MS = 12_000;
+/** The longest the two-copy test waits for the winner (the fake git holds at most 8 s) to reach its first check. */
+/** Slack for the fixture setup and the removal of the temporary directories. */
+const CLEANUP_MS = 5_000;
+const WAIT_MS = 5_000;
+const VERSION = "1.2.3";
+
+type Rig = {
+  dir: string;
+  lock: string;
+  calls: string;
+  env: Record<string, string>;
+  base: Record<string, string>;
+};
+
+/** Fake git, bun and gh. FAKE_GIT_DIRTY, FAKE_GIT_HOLD (a file to wait for) and FAKE_LINT steer them. */
+function rig(): Rig {
+  const dir = tempDir("devd-release-lock-");
+  const stubs = join(dir, "stubs");
+  const work = join(dir, "work");
+  mkdirSync(stubs);
+  mkdirSync(work);
+  const calls = join(dir, "calls.log");
+  const scripts = join(dir, "scripts");
+  mkdirSync(scripts);
+  writeFileSync(
+    join(scripts, "release.sh"),
+    readFileSync(join(REPO_ROOT, "scripts", "release.sh"), "utf8"),
+  );
+  writeFileSync(
+    join(stubs, "git"),
+    `#!/bin/sh
+echo "git $*" >> "${calls}"
+if [ -n "\${FAKE_GIT_HOLD:-}" ] && [ "$*" = "rev-parse --show-toplevel" ]; then
+  echo "holding" >> "${calls}.hold"
+  i=0; while [ ! -e "$FAKE_GIT_HOLD" ] && [ $i -lt 160 ]; do sleep 0.05; i=$((i+1)); done
+fi
+case "$*" in
+  "rev-parse --show-toplevel") echo "${work}" ;;
+  "status --porcelain") [ -n "\${FAKE_GIT_DIRTY:-}" ] && echo " M file" ; exit 0 ;;
+  "rev-parse -q --verify refs/tags/"*) exit 1 ;;
+  "rev-parse HEAD"|"rev-parse -q --verify refs/remotes/origin/main") echo abc123 ;;
+  *) exit 0 ;;
+esac
+`,
+    { mode: 0o755 },
+  );
+  writeFileSync(
+    join(stubs, "bun"),
+    `#!/bin/sh
+echo "bun $*" >> "${calls}"
+case "$*" in
+  "run lint") [ -n "\${FAKE_LINT_FAIL:-}" ] && { echo "lint broke"; exit 7; }; exit 0 ;;
+  "run test:gate") exit 0 ;;
+  -e*) echo ${VERSION} ;;
+esac
+exit 0
+`,
+    { mode: 0o755 },
+  );
+  writeFileSync(join(stubs, "gh"), `#!/bin/sh\necho "gh $*" >> "${calls}"\n`, { mode: 0o755 });
+  const lock = join(dir, "release.lock");
+  const base = {
+    PATH: withPath(stubs),
+    DEVD_RELEASE_LOCK_DIR: lock,
+    DEVD_RELEASE_BUILD_CMD: 'echo stub > "$1"',
+  };
+  return { dir, lock, calls, base, env: childEnv(join(dir, "home"), base) };
+}
+
+async function run(r: Rig, extra: Record<string, string> = {}) {
+  const res = await exec({
+    cmd: "bash",
+    args: [join(r.dir, "scripts", "release.sh"), VERSION],
+    purpose: "test: release.sh lock",
+    timeoutMs: RUN_MS,
+    cwd: r.dir,
+    env: childEnv(join(r.dir, "home"), { ...r.base, ...extra }),
+  });
+  return { code: res.exitCode, output: `${res.stdout}\n${res.stderr}` };
+}
+
+/** The full refusal text of the lock, with the lock path and the holder note. */
+const refusal = (r: Rig, holder: string) =>
+  `release.sh: could not take the release lock ${r.lock}: another release may be running; if none is, remove that directory (${holder})`;
+
+const recorded = (r: Rig) => (existsSync(r.calls) ? readFileSync(r.calls, "utf8") : "");
+
+describe("scripts/release.sh lock", () => {
+  test("refuses at once when a live process holds the lock, with no git or bun call", async () => {
+    const r = rig();
+    mkdirSync(r.lock);
+    writeFileSync(join(r.lock, "pid"), `${process.pid}\n`);
+    const { code, output } = await run(r);
+    expect(code).toBe(1);
+    expect(output).toContain(refusal(r, `pid ${process.pid}`));
+    expect(recorded(r)).toBe("");
+  });
+
+  const pidFiles: ReadonlyArray<readonly [string, string | undefined]> = [
+    ["missing", undefined],
+    ["empty", ""],
+    ["not digits", "abc\n"],
+    ["digits then text", "123 abc\n"],
+  ];
+  for (const [name, content] of pidFiles) {
+    test(`says pid unknown and keeps the lock when the pid file is ${name}`, async () => {
+      const r = rig();
+      mkdirSync(r.lock);
+      if (content !== undefined) writeFileSync(join(r.lock, "pid"), content);
+      const { code, output } = await run(r);
+      expect(code).toBe(1);
+      expect(output).toContain(refusal(r, "pid unknown"));
+      expect(existsSync(r.lock)).toBe(true);
+      expect(recorded(r)).toBe("");
+    });
+  }
+
+  test("neither takes over nor removes a lock whose pid is dead", async () => {
+    const r = rig();
+    mkdirSync(r.lock);
+    writeFileSync(join(r.lock, "pid"), "2147483646\n");
+    const { code, output } = await run(r);
+    expect(code).toBe(1);
+    expect(output).toContain(
+      refusal(r, "pid unknown").replace("(pid unknown)", "(pid 2147483646)"),
+    );
+    expect(existsSync(r.lock)).toBe(true);
+    expect(recorded(r)).toBe("");
+  });
+
+  test("refuses when the lock directory cannot be made", async () => {
+    const r = rig();
+    const missing = join(r.dir, "no", "such", "x");
+    const { code, output } = await run(r, { DEVD_RELEASE_LOCK_DIR: missing });
+    expect(code).toBe(1);
+    expect(output).toContain(
+      `release.sh: could not take the release lock ${missing}: another release may be running; if none is, remove that directory (pid unknown)`,
+    );
+    expect(recorded(r)).toBe("");
+  });
+
+  test(
+    "lets exactly one of two simultaneous runs reach its first check",
+    async () => {
+      const r = rig();
+      const gate = join(r.dir, "release-hold");
+      const env = childEnv(join(r.dir, "home"), { ...r.base, FAKE_GIT_HOLD: gate });
+      const start = () =>
+        execHeld({
+          cmd: "bash",
+          args: [join(r.dir, "scripts", "release.sh"), VERSION],
+          purpose: "test: release.sh lock contender",
+          timeoutMs: RACE_MS,
+          cwd: r.dir,
+          env,
+        });
+      const a = start();
+      const b = start();
+      try {
+        const text = (o: { stdout: string; stderr: string }) => `${o.stdout}\n${o.stderr}`;
+        // The loser exits on its own while the winner waits in its first git call.
+        const first = await Promise.race([a.done, b.done]);
+        expect(first.exitCode).toBe(1);
+        expect(text(first)).toContain(refusal(r, "pid unknown").slice(0, -" (pid unknown)".length));
+        await waitForFile(`${r.calls}.hold`, WAIT_MS);
+        expect(recorded(r).trim().split("\n")).toEqual(["git rev-parse --show-toplevel"]);
+        expect(existsSync(r.lock)).toBe(true);
+        writeFileSync(gate, "");
+        const both = await Promise.all([a.done, b.done]);
+        const winner = both.filter((x) => x.exitCode === 0);
+        expect(winner).toHaveLength(1);
+        expect(
+          both.filter((x) => text(x).includes("could not take the release lock")),
+        ).toHaveLength(1);
+        expect(
+          recorded(r)
+            .split("\n")
+            .filter((l) => l === "bun run lint"),
+        ).toHaveLength(1);
+        expect(existsSync(r.lock)).toBe(false);
+      } finally {
+        await Promise.all([a.cancel(), b.cancel()]);
+      }
+    },
+    RACE_MS,
+  );
+
+  test(
+    "removes the lock after a success, a dirty-tree refusal and a failed check",
+    async () => {
+      const r = rig();
+      const ok = await run(r);
+      expect(ok.output).not.toContain("release.sh:");
+      expect(ok.code).toBe(0);
+      expect(recorded(r)).toContain("gh release create");
+      expect(existsSync(r.lock)).toBe(false);
+
+      const dirty = await run(r, { FAKE_GIT_DIRTY: "1" });
+      expect(dirty.code).toBe(1);
+      expect(dirty.output).toContain("the working tree is dirty");
+      expect(existsSync(r.lock)).toBe(false);
+
+      const failed = await run(r, { FAKE_LINT_FAIL: "1" });
+      expect(failed.code).toBe(7);
+      expect(existsSync(r.lock)).toBe(false);
+    },
+    3 * RUN_MS + CLEANUP_MS,
+  );
+
+  test("a refused contender leaves the holder's lock in place", async () => {
+    const r = rig();
+    mkdirSync(r.lock);
+    writeFileSync(join(r.lock, "pid"), `${process.pid}\n`);
+    await run(r);
+    expect(readFileSync(join(r.lock, "pid"), "utf8")).toBe(`${process.pid}\n`);
+  });
+});
diff --git a/test/integration/scripts/release.test.ts b/test/integration/scripts/release.test.ts
index 29251b6c..0c0f7451 100644
--- a/test/integration/scripts/release.test.ts
+++ b/test/integration/scripts/release.test.ts
@@ -16,7 +16,7 @@ import {
   symlinkSync,
   writeFileSync,
 } from "node:fs";
-import { join } from "node:path";
+import { dirname, join } from "node:path";
 import { exec, PKG_VERSION, REPO_ROOT } from "../../helpers/cli.ts";
 import { childEnv, withPath } from "../../helpers/env.ts";
 import { lastingTempDir } from "../../helpers/tmp.ts";
@@ -196,6 +196,7 @@ async function release(repo: Repo, version: string, extra: Record<string, string
     env: childEnv(repo.home, {
       ...repo.base,
       ...extra,
+      DEVD_RELEASE_LOCK_DIR: join(dirname(repo.dir), "release.lock"),
       DEVD_RELEASE_BUILD_CMD: `${join(repo.stubs, "stub-build")} "$1" "$2"`,
     }),
   });
```

## Changed files at HEAD

### scripts/release.sh

```
#!/usr/bin/env bash
# Publishes a devd release from a clean checkout: builds the linux-x64 and darwin-arm64 binaries and
# checksums.txt with `bun build --compile`, tags v<version>, pushes the tag, and
# attaches the files to a GitHub release with `gh release create`.
#
# usage: scripts/release.sh <version>
#
# Refuses a dirty tree, a version that does not match package.json, a tag that
# already exists, and a HEAD that is not origin/main. There is no hosted CI, so the
# release runs `bun run lint` and `bun run test:gate` itself on the commit it tags. Either
# one failing stops the release (gate exit 3 means inconclusive, a busy host or a busy
# gate lock: rerun later). Nothing is built, tagged or pushed on a refusal. No override exists.
set -euo pipefail

die() {
  printf 'release.sh: %s\n' "$*" >&2
  exit 1
}

version=${1:-}
[[ -n $version ]] || die "usage: scripts/release.sh <version>"

# One host-wide lock, taken before any check. mkdir is atomic. An existing lock always refuses:
# it is never removed or taken over here. The pid file is a hint for the message only.
lock=${DEVD_RELEASE_LOCK_DIR:-${TMPDIR:-/tmp}/devd-release-$(id -u).lock}
logs=""
have_lock=""
cleanup() {
  [[ -z $logs ]] || rm -rf "${logs:?}"
  if [[ -n $have_lock ]]; then
    rm -rf "${lock:?}"
    have_lock=""
  fi
}
trap cleanup EXIT
trap 'cleanup; exit 1' INT TERM HUP
if ! mkdir "$lock" 2>/dev/null; then
  holder=""
  if [[ -r $lock/pid ]]; then
    holder=$(cat "$lock/pid" 2>/dev/null || true)
  fi
  if [[ $holder =~ ^[0-9]+$ ]]; then
    holder="pid $holder"
  else
    holder="pid unknown"
  fi
  die "could not take the release lock $lock: another release may be running; if none is, remove that directory ($holder)"
fi
have_lock=1
printf '%s\n' "$$" >"$lock/pid"

root=$(git rev-parse --show-toplevel) || die "not inside a git checkout"
cd "$root"

[[ -z $(git status --porcelain) ]] || die "the working tree is dirty; commit or stash first"

pkg_version=$(bun -e 'console.log(JSON.parse(await Bun.file("package.json").text()).version)') ||
  die "could not read the version from package.json"
[[ $version == "$pkg_version" ]] ||
  die "version $version does not match package.json version $pkg_version"

tag="v$version"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  die "tag $tag already exists"
fi

git fetch -q origin main || die "could not fetch origin/main"
sha=$(git rev-parse HEAD)
[[ $sha == "$(git rev-parse -q --verify refs/remotes/origin/main)" ]] ||
  die "HEAD is not origin/main; release the commit that is pushed to main"

# check_unmoved: the checks ran on $sha, so $sha is what must be tagged.
check_unmoved() {
  [[ $(git rev-parse HEAD) == "$sha" ]] || die "HEAD moved during the checks; nothing was released"
  [[ -z $(git status --porcelain) ]] || die "the working tree changed during the checks; nothing was released"
}

# run_check <name> <log> <command...>: runs a command with its output in <log>. A failure
# prints the output and stops the release with the command's exit code.
run_check() {
  local name=$1 log=$2 code=0
  shift 2
  "$@" >"$log" 2>&1 || code=$?
  if ((code != 0)); then
    cat "$log" >&2
    if [[ $name == "test:gate" && $code -eq 3 ]]; then
      printf 'release.sh: the gate was inconclusive (busy host or busy lock); the release did not pass\n' >&2
      exit "$code"
    fi
    printf 'release.sh: %s failed (exit %s); nothing was released\n' "$name" "$code" >&2
    exit "$code"
  fi
}

logs=$(mktemp -d)
run_check lint "$logs/lint" bun run lint
run_check test:gate "$logs/gate" bun run test:gate
check_unmoved

sha256_line() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

out="$root/dist/$tag"
mkdir -p "$out"
# DEVD_RELEASE_BUILD_CMD names a shell command that builds at "$1", the output path, for the
# target "$2". A test sets it to a stub; a real release leaves it unset and compiles.
assets=(devd-linux-x64 devd-darwin-arm64)
for asset in "${assets[@]}"; do
  target="bun-${asset#devd-}"
  if [[ -n ${DEVD_RELEASE_BUILD_CMD:-} ]]; then
    bash -c "$DEVD_RELEASE_BUILD_CMD" release-build "$out/$asset" "$target"
  else
    bun build --compile --minify --target="$target" src/cli/main.ts --outfile "$out/$asset"
  fi
done
(cd "$out" && for asset in "${assets[@]}"; do sha256_line "$asset"; done >checksums.txt)

check_unmoved
git tag -a "$tag" -m "devd $version" "$sha"
git push origin "refs/tags/$tag"
gh release create "$tag" "$out/devd-linux-x64" "$out/devd-darwin-arm64" "$out/checksums.txt" \
  --verify-tag --title "devd $version" --notes "devd $version"
grep -E '^(unit tier|integration tier|total):' "$logs/gate" || true
grep -E '^lint times:' "$logs/lint" || true
printf 'released %s\n' "$tag"
```

### test/integration/budgets-4core.json

```
{
  "cli/detached-recovery-process.test.ts": {
    "old": 8,
    "p95_ms": 2438,
    "new": 8
  },
  "cli/metrics-timeline-binary.test.ts": {
    "old": 55,
    "p95_ms": 999,
    "new": 55
  },
  "cli/doctor.test.ts": {
    "old": 4,
    "p95_ms": 3857,
    "new": 8
  },
  "cli/closeout-processes.test.ts": {
    "old": 20,
    "p95_ms": 448,
    "new": 20
  },
  "cli/owner-push-processes.test.ts": {
    "old": 60,
    "p95_ms": 3200,
    "new": 60
  },
  "cli/followup-file-race.test.ts": {
    "old": 10,
    "p95_ms": 498,
    "new": 10
  },
  "cli/followup-project-inheritance.test.ts": {
    "old": 5,
    "p95_ms": 300,
    "new": 5
  },
  "cli/hook-gcloud.test.ts": {
    "old": 10,
    "p95_ms": 611,
    "new": 10
  },
  "cli/hook-tl-git.test.ts": {
    "old": 130,
    "p95_ms": 1100,
    "new": 130
  },
  "cli/pmv-post-merge.test.ts": {
    "old": 3,
    "p95_ms": 1100,
    "new": 20,
    "override": {
      "budget_s": 20,
      "reason": "MOX-1935 expands three git-only fixtures to eight PMV fixtures, with both scratch checkouts and 9.2 s of manager-command timeout and drain bounds; keep the original measured p95 unchanged and reserve time for the extra git setup."
    }
  },
  "cli/pmv-checkout.test.ts": {
    "old": 3,
    "p95_ms": 617,
    "new": 3
  },
  "cli/router.test.ts": {
    "old": 3,
    "p95_ms": 1362,
    "new": 3
  },
  "cli/unattended-loop.test.ts": {
    "old": 6,
    "p95_ms": 1902,
    "new": 6
  },
  "core/followup-drop.test.ts": {
    "old": 3,
    "p95_ms": 552,
    "new": 3
  },
  "core/review-cap-race.test.ts": {
    "old": 6,
    "p95_ms": 400,
    "new": 6
  },
  "core/locks.test.ts": {
    "old": 7,
    "p95_ms": 4698,
    "new": 10
  },
  "core/run.test.ts": {
    "old": 1.5,
    "p95_ms": 267,
    "new": 1.5
  },
  "core/store.test.ts": {
    "old": 3,
    "p95_ms": 1074,
    "new": 3
  },
  "gates/change.test.ts": {
    "old": 1.5,
    "p95_ms": 271,
    "new": 1.5
  },
  "gates/review-metrics.test.ts": {
    "old": 50,
    "p95_ms": 600,
    "new": 50
  },
  "gates/review-process.test.ts": {
    "old": 4,
    "p95_ms": 2804,
    "new": 6
  },
  "gates/review.test.ts": {
    "old": 4.5,
    "p95_ms": 1804,
    "new": 4.5
  },
  "helpers/mox-1936-redaction.test.ts": {
    "old": 25,
    "p95_ms": 382,
    "new": 25
  },
  "helpers/helpers.test.ts": {
    "old": 3,
    "p95_ms": 1749,
    "new": 4
  },
  "helpers/await-started.test.ts": {
    "old": 4,
    "p95_ms": 1500,
    "new": 4
  },
  "helpers/unit-guard.test.ts": {
    "old": 3,
    "p95_ms": 270,
    "new": 3
  },
  "lint/biome-rules.test.ts": {
    "old": 3,
    "p95_ms": 839,
    "new": 3
  },
  "lint/fixtures.test.ts": {
    "old": 23.5,
    "p95_ms": 21600,
    "new": 44
  },
  "lint/job-group.test.ts": {
    "old": 25,
    "p95_ms": 273,
    "new": 25
  },
  "lint/hygiene.test.ts": {
    "old": 3.5,
    "p95_ms": 2200,
    "new": 5
  },
  "machines/parallel-setup-clash.test.ts": {
    "old": 30,
    "p95_ms": 200,
    "new": 30
  },
  "machines/idle-intervals-process.test.ts": {
    "old": 15,
    "p95_ms": 1500,
    "new": 15
  },
  "machines/sweep-live.test.ts": {
    "old": 105,
    "p95_ms": 400,
    "new": 105
  },
  "machines/sweep-stack.test.ts": {
    "old": 125,
    "p95_ms": 300,
    "new": 125
  },
  "messages/tick-delivery-ownership.test.ts": {
    "old": 2,
    "p95_ms": 247,
    "new": 2
  },
  "messages/messages.test.ts": {
    "old": 9,
    "p95_ms": 1088,
    "new": 9
  },
  "messages/hq-quoting.test.ts": {
    "old": 4,
    "p95_ms": 272,
    "new": 4
  },
  "messages/stop-hook-limits-children.test.ts": {
    "old": 20,
    "p95_ms": 1000,
    "new": 20
  },
  "messages/stop-hook.test.ts": {
    "old": 6.5,
    "p95_ms": 3194,
    "new": 7
  },
  "messages/stop-hook-batch.test.ts": {
    "old": 5,
    "p95_ms": 886,
    "new": 5
  },
  "metrics/metrics.test.ts": {
    "old": 3,
    "p95_ms": 740,
    "new": 3
  },
  "remote/probe-script.test.ts": {
    "old": 4,
    "p95_ms": 160,
    "new": 4
  },
  "remote/transport.test.ts": {
    "old": 1,
    "p95_ms": 300,
    "new": 1
  },
  "scripts/audit.test.ts": {
    "old": 3,
    "p95_ms": 271,
    "new": 3
  },
  "scripts/install.test.ts": {
    "old": 6,
    "p95_ms": 7700,
    "new": 16
  },
  "scripts/lint-budget.test.ts": {
    "old": 5.5,
    "p95_ms": 2433,
    "new": 5.5
  },
  "scripts/mutation-proof.test.ts": {
    "old": 3,
    "p95_ms": 616,
    "new": 3
  },
  "scripts/release.test.ts": {
    "old": 12.5,
    "p95_ms": 5600,
    "new": 12.5
  },
  "scripts/release-lock.test.ts": {
    "old": 75,
    "p95_ms": 3000,
    "new": 75
  },
  "scripts/test-run-unit-args.test.ts": {
    "old": 3,
    "p95_ms": 1100,
    "new": 8,
    "override": {
      "budget_s": 8,
      "reason": "the file's waits are its deadlines: 1 s git init + 6 s gate run (10 x the 0.52 s p95 of the call alone) + 1 s setup; twice the file p95 is too tight beside other test files"
    }
  },
  "sessions/auth.test.ts": {
    "old": 3,
    "p95_ms": 155,
    "new": 3
  },
  "sessions/auto-resume-idle.test.ts": {
    "old": 8,
    "p95_ms": 1082,
    "new": 8
  },
  "sessions/resume-rate.test.ts": {
    "old": 8,
    "p95_ms": 500,
    "new": 8
  },
  "sessions/role-prompts.test.ts": {
    "old": 10,
    "p95_ms": 1900,
    "new": 10
  },
  "sessions/auto-resume-poll.test.ts": {
    "old": 8,
    "p95_ms": 1193,
    "new": 8
  },
  "sessions/card-text-refresh.test.ts": {
    "old": 8,
    "p95_ms": 1197,
    "new": 8
  },
  "sessions/spawn-landed.test.ts": {
    "old": 8,
    "p95_ms": 1400,
    "new": 8
  },
  "sessions/spawn-migration.test.ts": {
    "old": 8,
    "p95_ms": 3500,
    "new": 8
  },
  "sessions/spawn-decided.test.ts": {
    "old": 8,
    "p95_ms": 700,
    "new": 8
  },
  "sessions/auto-resume.test.ts": {
    "old": 8,
    "p95_ms": 965,
    "new": 8
  },
  "sessions/card-moves.test.ts": {
    "old": 3,
    "p95_ms": 621,
    "new": 3
  },
  "cli/stop-no-exit-tell.test.ts": {
    "old": 3,
    "p95_ms": 1500,
    "new": 3
  },
  "cli/stuck.test.ts": {
    "old": 3,
    "p95_ms": 1500,
    "new": 3
  },
  "sessions/done-detach.test.ts": {
    "old": 2,
    "p95_ms": 986,
    "new": 2
  },
  "sessions/done-unit-cleanup.test.ts": {
    "old": 90,
    "p95_ms": 500,
    "new": 90
  },
  "sessions/done.test.ts": {
    "old": 10.5,
    "p95_ms": 3056,
    "new": 10.5
  },
  "sessions/idle.test.ts": {
    "old": 4,
    "p95_ms": 498,
    "new": 4
  },
  "sessions/landed-cleanup.test.ts": {
    "old": 3.5,
    "p95_ms": 1091,
    "new": 3.5
  },
  "cli/card-ready-spawn.test.ts": {
    "old": 3,
    "p95_ms": 400,
    "new": 3
  },
  "sessions/launch-effort-inherit.test.ts": {
    "old": 3,
    "p95_ms": 300,
    "new": 3
  },
  "sessions/launch-effort-engineer.test.ts": {
    "old": 3,
    "p95_ms": 700,
    "new": 3
  },
  "sessions/launch-effort-class.test.ts": {
    "old": 130,
    "p95_ms": 1500,
    "new": 130
  },
  "sessions/launch-model-engineer.test.ts": {
    "old": 130,
    "p95_ms": 1500,
    "new": 130
  },
  "sessions/lifecycle.test.ts": {
    "old": 5,
    "p95_ms": 1421,
    "new": 5
  },
  "sessions/macos-detach-survives.test.ts": {
    "old": 3,
    "p95_ms": 500,
    "new": 10,
    "override": {
      "budget_s": 10,
      "reason": "the longest chain of waits in one test is the 5 s parent deadline plus the 3 s kill-and-reap poll, and setup adds under 1 s"
    }
  },
  "sessions/macos-launcher-run.test.ts": {
    "old": 8,
    "p95_ms": 500,
    "new": 8
  },
  "sessions/macos-start-log.test.ts": {
    "old": 8,
    "p95_ms": 500,
    "new": 8
  },
  "sessions/owner-prompt.test.ts": {
    "old": 8,
    "p95_ms": 1076,
    "new": 8
  },
  "sessions/preflight-git.test.ts": {
    "old": 2,
    "p95_ms": 272,
    "new": 2
  },
  "sessions/preflight.test.ts": {
    "old": 6,
    "p95_ms": 1299,
    "new": 6
  },
  "sessions/run-manifest-spawn.test.ts": {
    "old": 2,
    "p95_ms": 400,
    "new": 130,
    "override": {
      "budget_s": 130,
      "reason": "the longest chain of waits in one spawn is its git deadlines: 2 worktree checks at 60 s + 1 manifest call at 10 s = 130 s, the tier ceiling; none is reached, the file runs in well under a second"
    }
  },
  "sessions/spawn-card-stamp.test.ts": {
    "old": 3,
    "p95_ms": 400,
    "new": 3
  },
  "sessions/spawn-brief-file.test.ts": {
    "old": 3,
    "p95_ms": 734,
    "new": 3
  },
  "sessions/spawn-brief.test.ts": {
    "old": 3,
    "p95_ms": 387,
    "new": 3
  },
  "sessions/remote-lifecycle.test.ts": {
    "old": 2,
    "p95_ms": 387,
    "new": 2
  },
  "sessions/stopped-stays-stopped.test.ts": {
    "old": 8,
    "p95_ms": 2000,
    "new": 8
  },
  "sessions/auto-resume-wake.test.ts": {
    "old": 2,
    "p95_ms": 800,
    "new": 2
  },
  "sessions/resume-wake.test.ts": {
    "old": 2,
    "p95_ms": 500,
    "new": 2
  },
  "sessions/spawn-engineers-flag.test.ts": {
    "old": 10,
    "p95_ms": 500,
    "new": 10
  },
  "sessions/machine-ensure-sync.test.ts": {
    "old": 3,
    "p95_ms": 500,
    "new": 3
  },
  "sessions/spawn-stale-worker.test.ts": {
    "old": 2,
    "p95_ms": 400,
    "new": 2
  },
  "sessions/spawn-remote.test.ts": {
    "old": 4,
    "p95_ms": 616,
    "new": 4
  },
  "sessions/spawn-reconcile.test.ts": {
    "old": 3.5,
    "p95_ms": 976,
    "new": 3.5
  },
  "sessions/worker-start.test.ts": {
    "old": 4,
    "p95_ms": 853,
    "new": 4
  },
  "sessions/worker-stop-left-unit.test.ts": {
    "old": 4,
    "p95_ms": 500,
    "new": 4
  },
  "sessions/worker-verbs.test.ts": {
    "old": 7.5,
    "p95_ms": 2587,
    "new": 7.5
  },
  "sessions/send-keys-fakes.test.ts": {
    "old": 2,
    "p95_ms": 155,
    "new": 2
  },
  "sessions/spawn.test.ts": {
    "old": 4,
    "p95_ms": 1539,
    "new": 4
  },
  "sessions/stalled-verify.test.ts": {
    "old": 6,
    "p95_ms": 732,
    "new": 6
  },
  "sessions/stalled-verify-dead.test.ts": {
    "old": 6,
    "p95_ms": 504,
    "new": 6
  },
  "sessions/pane-check-poll.test.ts": {
    "old": 8,
    "p95_ms": 622,
    "new": 8
  },
  "sessions/poll-single-classifier.test.ts": {
    "old": 4,
    "p95_ms": 1145,
    "new": 4
  },
  "sessions/settled-ask-wake.test.ts": {
    "old": 5,
    "p95_ms": 1900,
    "new": 5
  },
  "sessions/stalled-wake.test.ts": {
    "old": 6,
    "p95_ms": 3283,
    "new": 7
  },
  "sessions/trust.test.ts": {
    "old": 3,
    "p95_ms": 537,
    "new": 3
  },
  "sessions/versions.test.ts": {
    "old": 3,
    "p95_ms": 988,
    "new": 3
  },
  "sessions/worktrees.test.ts": {
    "old": 6,
    "p95_ms": 1313,
    "new": 6
  },
  "ship/keyless.test.ts": {
    "old": 3,
    "p95_ms": 1193,
    "new": 3
  },
  "ship/ship-hq-ledger.test.ts": {
    "old": 2,
    "p95_ms": 800,
    "new": 2
  },
  "ship/ship-api.test.ts": {
    "old": 2.5,
    "p95_ms": 1300,
    "new": 3
  },
  "ship/ship-closes-blocked-session.test.ts": {
    "old": 15,
    "p95_ms": 800,
    "new": 15
  },
  "ship/rebase-conflict.test.ts": {
    "old": 60,
    "p95_ms": 1000,
    "new": 60
  },
  "ship/ship-tl-waiver.test.ts": {
    "old": 40,
    "p95_ms": 1000,
    "new": 40
  },
  "ship/ship.test.ts": {
    "old": 9,
    "p95_ms": 3238,
    "new": 9
  },
  "vcs/github-ship-checks.test.ts": {
    "old": 25,
    "p95_ms": 1153,
    "new": 25
  },
  "vcs/github.test.ts": {
    "old": 1.5,
    "p95_ms": 157,
    "new": 1.5
  },
  "vcs/patch-id.test.ts": {
    "old": 20,
    "p95_ms": 389,
    "new": 20
  },
  "verify/dead-row-release.test.ts": {
    "old": 35,
    "p95_ms": 500,
    "new": 35
  },
  "verify/gate.test.ts": {
    "old": 15,
    "p95_ms": 1654,
    "new": 15
  },
  "verify/marker.test.ts": {
    "old": 15,
    "p95_ms": 504,
    "new": 15
  },
  "verify/marker-pid.test.ts": {
    "old": 5,
    "p95_ms": 156,
    "new": 5
  },
  "verify/overrun.test.ts": {
    "old": 15,
    "p95_ms": 1078,
    "new": 15
  },
  "verify/over-budget-load.test.ts": {
    "old": 130,
    "p95_ms": 1800,
    "new": 130
  },
  "verify/verify.test.ts": {
    "old": 15,
    "p95_ms": 6924,
    "new": 55,
    "override": {
      "budget_s": 55,
      "reason": "15 s existing file budget plus a 30 s clone ownership test and 10 s cleanup margin"
    }
  },
  "scripts/budgets-4core.test.ts": {
    "old": 2,
    "p95_ms": 156,
    "new": 2
  },
  "verify/load.test.ts": {
    "old": 125,
    "p95_ms": 1000,
    "new": 125
  },
  "gates/review-reply.test.ts": {
    "old": 25,
    "p95_ms": 2500,
    "new": 25
  },
  "gates/review-report.test.ts": {
    "old": 1,
    "p95_ms": 400,
    "new": 1
  },
  "gates/review-waive-check.test.ts": {
    "old": 35,
    "p95_ms": 1500,
    "new": 35
  },
  "gates/review-waive.test.ts": {
    "old": 5,
    "p95_ms": 1000,
    "new": 5
  },
  "gates/review-hq.test.ts": {
    "old": 8,
    "p95_ms": 900,
    "new": 8
  },
  "ship/ship-hq.test.ts": {
    "old": 8,
    "p95_ms": 1100,
    "new": 8
  },
  "verify/overrun-hq.test.ts": {
    "old": 10,
    "p95_ms": 500,
    "new": 10
  },
  "verify/verify-hq-events.test.ts": {
    "old": 10,
    "p95_ms": 500,
    "new": 10
  },
  "machines/slots-old.test.ts": {
    "old": 50,
    "p95_ms": 300,
    "new": 50
  },
  "machines/slots-mutations.test.ts": {
    "old": 100,
    "p95_ms": 3400,
    "new": 100
  },
  "machines/slots-concurrent.test.ts": {
    "old": 30,
    "p95_ms": 200,
    "new": 30
  },
  "cli/poll-tick.test.ts": {
    "old": 5,
    "p95_ms": 2400,
    "new": 5
  },
  "cli/poll-followup-fresh-process.test.ts": {
    "old": 32,
    "p95_ms": 600,
    "new": 45,
    "override": {
      "budget_s": 45,
      "reason": "Busy-pane recovery adds a second 15-second worker deadline; the case allows 40 seconds for both passes and cleanup."
    }
  },
  "cli/tick-done-landed.test.ts": {
    "old": 4,
    "p95_ms": 300,
    "new": 4
  },
  "cli/tick-release-sync.test.ts": {
    "old": 6,
    "p95_ms": 700,
    "new": 6
  },
  "cli/tick-stale.test.ts": {
    "old": 2,
    "p95_ms": 900,
    "new": 2
  },
  "cli/tick-orphans.test.ts": {
    "old": 6,
    "p95_ms": 700,
    "new": 6
  },
  "cli/tick-finish.test.ts": {
    "old": 4,
    "p95_ms": 1700,
    "new": 4
  },
  "cli/tick-closeout-compare.test.ts": {
    "old": 4,
    "p95_ms": 200,
    "new": 4
  },
  "cli/tick-spawn.test.ts": {
    "old": 3,
    "p95_ms": 1000,
    "new": 3
  },
  "cli/tick.test.ts": {
    "old": 3,
    "p95_ms": 1100,
    "new": 3
  },
  "cli/scan.test.ts": {
    "old": 2,
    "p95_ms": 500,
    "new": 2
  },
  "cli/scan-entry.test.ts": {
    "old": 22,
    "p95_ms": 600,
    "new": 22
  },
  "cli/tell-pane-rig-exit.test.ts": {
    "old": 55,
    "p95_ms": 3300,
    "new": 55
  },
  "cli/tell-pane-tmux.test.ts": {
    "old": 110,
    "p95_ms": 2400,
    "new": 110
  },
  "cli/session-clear-input-tmux.test.ts": {
    "old": 55,
    "p95_ms": 6000,
    "new": 55
  },
  "cli/tell-pane-tmux-draft.test.ts": {
    "old": 60,
    "p95_ms": 1500,
    "new": 60
  },
  "cli/tell-pane-tmux-busy.test.ts": {
    "old": 85,
    "p95_ms": 1400,
    "new": 85
  },
  "core/session-usage-contention.test.ts": {
    "old": 20,
    "p95_ms": 7500,
    "new": 20
  },
  "core/store-outcome-overlap.test.ts": {
    "old": 15,
    "p95_ms": 1800,
    "new": 15
  },
  "scripts/drill.test.ts": {
    "old": 16,
    "p95_ms": 7900,
    "new": 16
  },
  "tick/tl-wake.test.ts": {
    "old": 1,
    "p95_ms": 400,
    "new": 1
  },
  "tick/waiting-wake.test.ts": {
    "old": 1,
    "p95_ms": 400,
    "new": 1
  },
  "tick/resume-wake.test.ts": {
    "old": 3,
    "p95_ms": 340,
    "new": 3
  },
  "cli/release-run-entry.test.ts": {
    "old": 12,
    "p95_ms": 900,
    "new": 12
  },
  "tick/release-run.test.ts": {
    "old": 125,
    "p95_ms": 4700,
    "new": 125
  },
  "core/store-release-result-race.test.ts": {
    "old": 20,
    "p95_ms": 300,
    "new": 20
  },
  "cli/release-retry-exec.test.ts": {
    "old": 35,
    "p95_ms": 300,
    "new": 35
  },
  "cli/tick-matrix.test.ts": {
    "old": 2,
    "p95_ms": 400,
    "new": 2
  },
  "scripts/test-run-fast-refusal.test.ts": {
    "old": 90,
    "p95_ms": 1500,
    "new": 90
  },
  "scripts/test-run-hook.test.ts": {
    "old": 12,
    "p95_ms": 1900,
    "new": 80,
    "override": {
      "budget_s": 80,
      "reason": "the bounded real hung-child test takes the 20 s bound by design, and the file's other tests can each wait up to their 20 s bound with cleanup; the longest single test is 50 s, and the budget leaves room for the 20 s test beside the normal runs"
    }
  },
  "scripts/test-run-cpu-share.test.ts": {
    "old": 25,
    "p95_ms": 500,
    "new": 25
  },
  "scripts/test-run-slots.test.ts": {
    "old": 110,
    "p95_ms": 8300,
    "new": 110
  },
  "claude-login.test.ts": {
    "old": 8,
    "p95_ms": 600,
    "new": 8
  },
  "cli/spec-cap-routing.test.ts": {
    "old": 10,
    "p95_ms": 600,
    "new": 10
  },
  "cli/review-spec-codex-process.test.ts": {
    "old": 85,
    "p95_ms": 3227,
    "new": 85
  },
  "cli/review-spec-cap-binary.test.ts": {
    "old": 130,
    "p95_ms": 900,
    "new": 130
  },
  "cli/repeat-ask-binary.test.ts": {
    "old": 130,
    "p95_ms": 2000,
    "new": 130
  },
  "cli/message-refusals.test.ts": {
    "old": 130,
    "p95_ms": 1500,
    "new": 130
  },
  "cli/review-spec-proof-class.test.ts": {
    "old": 5,
    "p95_ms": 600,
    "new": 5
  },
  "cli/review-spec-override.test.ts": {
    "old": 70,
    "p95_ms": 600,
    "new": 70
  },
  "core/store-answer-claim-overlap.test.ts": {
    "old": 25,
    "p95_ms": 3000,
    "new": 25
  },
  "core/store-auto-reply-race.test.ts": {
    "old": 45,
    "p95_ms": 800,
    "new": 45
  },
  "core/store-answer-contention.test.ts": {
    "old": 10,
    "p95_ms": 900,
    "new": 10
  },
  "messages/auto-address.test.ts": {
    "old": 6,
    "p95_ms": 300,
    "new": 6
  },
  "cli/decision-processes.test.ts": {
    "old": 40,
    "p95_ms": 2500,
    "new": 40
  },
  "cli/card-next-persist.test.ts": {
    "old": 4,
    "p95_ms": 300,
    "new": 4
  },
  "gates/outcome-events.test.ts": {
    "old": 8,
    "p95_ms": 400,
    "new": 8
  },
  "cli/verify-reset-stale-binary.test.ts": {
    "old": 12,
    "p95_ms": 900,
    "new": 25,
    "override": {
      "budget_s": 25,
      "reason": "the longest chain of waits: 2 s setup + one reset call at an 8 s deadline + 10 s cleanup = 20 s; none is reached, the file runs in well under a second"
    }
  },
  "tick/verify-reset-tick.test.ts": {
    "old": 10,
    "p95_ms": 300,
    "new": 10
  },
  "ship/quality-judge-ship.test.ts": {
    "old": 60,
    "p95_ms": 800,
    "new": 90,
    "override": {
      "budget_s": 90,
      "reason": "the longest test makes two ship calls with the 30 s ship deadline each, plus setup; a call ends within a second when it runs"
    }
  },
  "cli/groom-wake-config.test.ts": {
    "old": 4,
    "p95_ms": 200,
    "new": 4
  },
  "cli/rank-keys-live.test.ts": {
    "old": 4,
    "p95_ms": 200,
    "new": 4
  },
  "cli/owner-tell-reply-target.test.ts": {
    "old": 5,
    "p95_ms": 300,
    "new": 5
  },
  "cli/owner-refused-push.test.ts": {
    "old": 5,
    "p95_ms": 300,
    "new": 5
  },
  "messages/coordination-crossflow.test.ts": {
    "old": 2,
    "p95_ms": 869,
    "new": 2
  },
  "messages/tl-start-replay.test.ts": {
    "old": 5,
    "p95_ms": 600,
    "new": 5
  },
  "cli/inbox-wait.test.ts": {
    "old": 30,
    "p95_ms": 3000,
    "new": 30
  },
  "pmv/stored-verify-landed-tree.test.ts": {
    "old": 120,
    "p95_ms": 3000,
    "new": 120
  },
  "pmv/pmv-merge-notice.test.ts": {
    "old": 3,
    "p95_ms": 300,
    "new": 3
  },
  "pmv/pending-dependency.test.ts": {
    "old": 3,
    "p95_ms": 300,
    "new": 3
  },
  "poll/owner-blocker-reminder-loop.test.ts": {
    "old": 10,
    "p95_ms": 300,
    "new": 10
  },
  "poll/owner-listen.test.ts": {
    "old": 60,
    "p95_ms": 1000,
    "new": 60
  },
  "verify/base-flag.test.ts": {
    "old": 130,
    "p95_ms": 500,
    "new": 130
  },
  "verify/base-border.test.ts": {
    "old": 30,
    "p95_ms": 500,
    "new": 130,
    "override": {
      "budget_s": 130,
      "reason": "3 s template + 41.5 s existing test + 77.25 s pytest test + 5 s shared cleanup = 126.75 s"
    }
  },
  "sessions/stuck-frees-slot.test.ts": {
    "old": 4,
    "p95_ms": 500,
    "new": 4
  },
  "sessions/resume-reopened.test.ts": {
    "old": 1,
    "p95_ms": 400,
    "new": 1
  },
  "cli/improve-apply-processes.test.ts": {
    "old": 12,
    "p95_ms": 800,
    "new": 12
  },
  "sessions/sessions-hq-shape.test.ts": {
    "old": 130,
    "p95_ms": 7200,
    "new": 130
  },
  "cli/source-run-store-guard.test.ts": {
    "old": 70,
    "p95_ms": 3000,
    "new": 70
  },
  "scripts/test-run-admission.test.ts": {
    "old": 60,
    "p95_ms": 1000,
    "new": 60
  },
  "scripts/test-run-binary-cache.test.ts": {
    "old": 80,
    "p95_ms": 4500,
    "new": 80
  },
  "scripts/test-run-busy-order.test.ts": {
    "old": 30,
    "p95_ms": 4000,
    "new": 30
  },
  "scripts/test-run-order.test.ts": {
    "old": 60,
    "p95_ms": 2400,
    "new": 60
  },
  "scripts/test-run-batch.test.ts": {
    "old": 80,
    "p95_ms": 20000,
    "new": 80
  },
  "scripts/test-run-part1.test.ts": {
    "old": 45,
    "p95_ms": 5300,
    "new": 45
  },
  "scripts/test-run-part2.test.ts": {
    "old": 45,
    "p95_ms": 5900,
    "new": 45
  },
  "scripts/test-run-part3.test.ts": {
    "old": 45,
    "p95_ms": 3700,
    "new": 45
  },
  "scripts/test-run-silent-failure.test.ts": {
    "old": 80,
    "p95_ms": 3000,
    "new": 80
  },
  "scripts/test-run-attempt-report.test.ts": {
    "old": 60,
    "p95_ms": 4000,
    "new": 60
  },
  "scripts/test-run-why.test.ts": {
    "old": 25,
    "p95_ms": 3000,
    "new": 25
  },
  "scripts/test-run-part4.test.ts": {
    "old": 45,
    "p95_ms": 6100,
    "new": 45
  },
  "scripts/test-run-part5.test.ts": {
    "old": 45,
    "p95_ms": 5800,
    "new": 45
  },
  "lint/gitleaks-range.test.ts": {
    "old": 125,
    "p95_ms": 5300,
    "new": 125
  },
  "verify/gate-stamp.test.ts": {
    "old": 120,
    "p95_ms": 1600,
    "new": 120
  },
  "scripts/test-run-baseline-source.test.ts": {
    "old": 40,
    "p95_ms": 600,
    "new": 40
  },
  "ship/two-stage-gate.test.ts": {
    "old": 120,
    "p95_ms": 2000,
    "new": 120
  },
  "ship/after-clean-rebase.test.ts": {
    "old": 120,
    "p95_ms": 2000,
    "new": 120
  },
  "tick/triage-pass.test.ts": {
    "old": 5,
    "p95_ms": 400,
    "new": 5
  },
  "verify/targeted-cmd-run.test.ts": {
    "old": 15,
    "p95_ms": 300,
    "new": 15
  },
  "sessions/session-secret.test.ts": {
    "old": 30,
    "p95_ms": 400,
    "new": 30
  },
  "sessions/remote-start-secret-hash.test.ts": {
    "old": 4,
    "p95_ms": 900,
    "new": 4
  },
  "sessions/resume-new-secret.test.ts": {
    "old": 12,
    "p95_ms": 900,
    "new": 12
  },
  "sessions/done-handoff-secret-file.test.ts": {
    "old": 10,
    "p95_ms": 400,
    "new": 10
  },
  "lint/gitignore-test-gate-files.test.ts": {
    "old": 12,
    "p95_ms": 100,
    "new": 12
  },
  "ship/clean-rebase-biome.test.ts": {
    "old": 25,
    "p95_ms": 1000,
    "new": 25
  },
  "cli/tl-wakes.test.ts": {
    "old": 130,
    "p95_ms": 4000,
    "new": 130
  },
  "sessions/spawn-card-class.test.ts": {
    "old": 2,
    "p95_ms": 900,
    "new": 130,
    "override": {
      "budget_s": 130,
      "reason": "the longest chain of waits in one spawn is its git deadlines: 2 worktree checks at 60 s + 1 manifest call at 10 s = 130 s, the tier ceiling; none is reached, the file runs in well under a second"
    }
  },
  "tick/done-moved-events-cli.test.ts": {
    "old": 5,
    "p95_ms": 300,
    "new": 5
  },
  "metrics/verify-causes-command.test.ts": {
    "old": 25,
    "p95_ms": 1500,
    "new": 25
  },
  "verify/attempt-tree.test.ts": {
    "old": 40,
    "p95_ms": 1500,
    "new": 40
  },
  "cli/owner-prompt-engineer.test.ts": {
    "old": 5,
    "p95_ms": 600,
    "new": 5
  },
  "eval/role.test.ts": {
    "old": 12,
    "p95_ms": 800,
    "new": 12
  },
  "cli/replay-set-cli.test.ts": {
    "old": 20,
    "p95_ms": 1500,
    "new": 20
  },
  "core/manager-executor.test.ts": {
    "old": 10,
    "p95_ms": 1137,
    "new": 10
  },
  "core/manager-executor-escaped.test.ts": {
    "old": 10,
    "p95_ms": 1725,
    "new": 10
  },
  "metrics/escalations.test.ts": {
    "old": 15,
    "p95_ms": 547,
    "new": 15
  },
  "sessions/resume-authority.test.ts": {
    "old": 8,
    "p95_ms": 2371,
    "new": 8
  },
  "scripts/test-gate.test.ts": {
    "old": 10,
    "p95_ms": 3166,
    "new": 10
  },
  "vcs/check-file-untracked.test.ts": {
    "old": 25,
    "p95_ms": 1000,
    "new": 25
  },
  "scripts/test-run-soft-total.test.ts": {
    "old": 90,
    "p95_ms": 8000,
    "new": 90
  },
  "cli/sessions-unreachable-clear.test.ts": {
    "old": 125,
    "p95_ms": 5000,
    "new": 125
  },
  "cli/tick-canceled-engineer.test.ts": {
    "old": 2,
    "p95_ms": 300,
    "new": 2
  }
}
```

### test/integration/manifest.json

```
[
  {
    "file": "cli/detached-recovery-process.test.ts",
    "why": "source and compiled detached child survive parent exit on disposable stores",
    "budget_s": 8
  },
  {
    "file": "cli/metrics-timeline-binary.test.ts",
    "why": "5 s setup + four 10 s compiled CLI child limits + 5 s cleanup = 50 s test timeout; 5 s runner startup and cleanup = 55 s",
    "budget_s": 55
  },
  {
    "file": "cli/doctor.test.ts",
    "why": "runs the compiled devd binary against stub tools on a minimal PATH",
    "budget_s": 8
  },
  {
    "file": "cli/verify-reset-stale-binary.test.ts",
    "why": "runs the compiled devd binary to reset a verify budget that holds a stale running row",
    "budget_s": 25
  },
  {
    "file": "cli/closeout-processes.test.ts",
    "why": "two real command processes on one database, one held pending on a gate file",
    "budget_s": 20,
    "light": true
  },
  {
    "file": "cli/owner-tell-reply-target.test.ts",
    "why": "a tell to the owner through the command entry point on a database file that a new store object reopens",
    "budget_s": 5,
    "light": true
  },
  {
    "file": "cli/owner-refused-push.test.ts",
    "why": "a refused owner push through the command entry point on a database file that a new store object reopens",
    "budget_s": 5,
    "light": true
  },
  {
    "file": "cli/owner-push-processes.test.ts",
    "why": "real poll processes on one database and locks directory, with a stub owner push held open by a gate file",
    "budget_s": 60
  },
  {
    "file": "cli/followup-file-race.test.ts",
    "why": "gated concurrent follow-up filings wait on real-time deadlines",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "cli/followup-project-inheritance.test.ts",
    "why": "files a follow-up and reads the card back through the command entry point",
    "budget_s": 5,
    "light": true
  },
  {
    "file": "cli/hook-gcloud.test.ts",
    "why": "runs a fake gcloud as a real child, and a real timeout kills a sleeping one",
    "budget_s": 10
  },
  {
    "file": "cli/hook-tl-git.test.ts",
    "why": "runs the compiled devd as hook processes",
    "budget_s": 130
  },
  {
    "file": "cli/poll-tick.test.ts",
    "why": "runs devd poll and its tick pass against the scripted session runner, which starts real devd hook processes elsewhere",
    "budget_s": 5
  },
  {
    "file": "cli/poll-followup-fresh-process.test.ts",
    "why": "runs overlapping poll processes and retries ordinary delivery after a busy pane",
    "budget_s": 45
  },
  {
    "file": "cli/tick-done-landed.test.ts",
    "why": "runs the whole devd tick command with the scripted session runner, which starts real devd hook processes elsewhere",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "cli/tick-matrix.test.ts",
    "why": "runs the whole devd tick command with the scripted session runner, to check the matrix launch starts from the installed release",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "cli/tick-release-sync.test.ts",
    "why": "runs the whole devd tick command with the scripted session runner, to check the release sync starts from the installed version",
    "budget_s": 6
  },
  {
    "file": "cli/tick-stale.test.ts",
    "why": "uses the scripted session runner, which starts real devd hook processes elsewhere",
    "budget_s": 2
  },
  {
    "file": "cli/tick-closeout-compare.test.ts",
    "why": "runs the production tick entry point three times against a real store",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "cli/tick-finish.test.ts",
    "why": "uses the scripted session runner, which starts real devd hook processes elsewhere",
    "budget_s": 4
  },
  {
    "file": "cli/tick-orphans.test.ts",
    "why": "uses the scripted session runner, which starts real devd hook processes elsewhere; a failed test waits up to 2 s per pending pass",
    "budget_s": 6
  },
  {
    "file": "cli/tick-spawn.test.ts",
    "why": "runs devd tick with its real nested devd spawn against the scripted session runner and a real git repo",
    "budget_s": 3
  },
  {
    "file": "cli/tick.test.ts",
    "why": "uses the scripted session runner, which starts real devd hook processes elsewhere",
    "budget_s": 3
  },
  {
    "file": "cli/scan.test.ts",
    "why": "uses the scripted session runner, which starts real devd hook processes elsewhere",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "cli/scan-entry.test.ts",
    "why": "runs the real entry point against a fixture store; two child runs with a 10 s kill limit each, 20 s, plus setup",
    "budget_s": 22
  },
  {
    "file": "cli/tell-pane-tmux.test.ts",
    "why": "starts a real tmux session and types into it with the real runner, two tests; one test at the worst: tmux start 5 s, rule wait 5 s, text wait 5 s, tell 28 s (a pane read, a text call and two Enter calls of 2 s each, a 1 s wait, two rounds of three 1 s waits and 2 s reads), file wait 5 s, cleanup 5 s, previous-server check 2 s, server-exit check 2 s: 57 s; two tests: 114 s",
    "budget_s": 110
  },
  {
    "file": "cli/session-clear-input-tmux.test.ts",
    "why": "starts a real tmux session that shows a three-line draft and clears it with the real runner: socket wait 5 s, session start 5 s, draft poll 5 s plus one 5 s capture running past its deadline, the command at the worst (a 2 s pane read, two 2 s key calls, three 200 ms waits with a 2 s read each: 18.6 s), final capture 5 s, kill-server 5 s, server-exit check 2 s: 50.6 s",
    "budget_s": 55
  },
  {
    "file": "cli/tell-pane-tmux-draft.test.ts",
    "why": "starts a real tmux session, types a draft into it and checks that the tell leaves it as it is: tmux start 5 s, rule wait 5 s, text wait 5 s, tell 28 s (a pane read, a text call and two Enter calls of 2 s each, a 1 s wait, two rounds of three 1 s waits and 2 s reads), file wait 5 s, cleanup 5 s, previous-server check 2 s, server-exit check 2 s: 57 s",
    "budget_s": 60
  },
  {
    "file": "cli/tell-pane-tmux-busy.test.ts",
    "why": "starts a real tmux session whose script shows a running-turn footer, or whose box gets a key during the wait before Enter, with the real runner, two tests; the busy test: tmux start 5 s, rule wait 5 s, footer wait 5 s, a 2 s pane read, a 100 ms capture, cleanup 5 s, previous-server check 2 s, server-exit check 2 s: 27 s; the changed test: tmux start 5 s, rule wait 5 s, text wait 5 s, a 5 s key call, a 5 s wait for the key to show, tell 28 s, cleanup 5 s, previous-server check 2 s, server-exit check 2 s: 62 s; two tests: 89 s",
    "budget_s": 85
  },
  {
    "file": "cli/tell-pane-rig-exit.test.ts",
    "why": "starts real tmux servers to check that the rig confirms the owned server exited; the longest test starts two rigs and makes two refused starts: each started rig has a socket wait 5 s, a new-session call 5 s, a rule wait 5 s and a kill-server call 5 s: 20 s; first rig 20 s and a 0.2 s exit check; two refused starts 0.2 s each; last rig previous-server check 2 s, 20 s and exit check 2 s: 44.6 s in all",
    "budget_s": 55
  },
  {
    "file": "cli/pmv-post-merge.test.ts",
    "why": "eight real-git PMV fixtures, including both scratch worktrees; four manager commands capped at 1 s each and one timeout command capped at 0.2 s, each with a 1 s drain cap: 9.2 s of command bounds plus expanded git setup; denial starts no command",
    "budget_s": 20
  },
  {
    "file": "cli/pmv-checkout.test.ts",
    "why": "runs real git in a card worktree against a bare remote",
    "budget_s": 3
  },
  {
    "file": "cli/router.test.ts",
    "why": "runs the real entry point with bun for object-key commands",
    "budget_s": 3
  },
  {
    "file": "cli/stop-no-exit-tell.test.ts",
    "why": "devd stop by a TL and an EM session on a fake runner; two tests, no waits beyond setup",
    "budget_s": 3
  },
  {
    "file": "cli/stuck.test.ts",
    "why": "devd stuck on a real git worktree with a fake session runner; ten tests, p95 1.5 s on 5 runs",
    "budget_s": 3
  },
  {
    "file": "cli/unattended-loop.test.ts",
    "why": "three cards ship through poll, a TL and Engineers on fakes, with real git repositories",
    "budget_s": 6
  },
  {
    "file": "core/followup-drop.test.ts",
    "why": "several processes drop one follow-up at once",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "core/review-cap-race.test.ts",
    "why": "two processes raise one review cap at once",
    "budget_s": 6,
    "light": true
  },
  {
    "file": "core/session-usage-contention.test.ts",
    "why": "a second thread holds the write lock while checkSessions stores a session's usage",
    "budget_s": 20
  },
  {
    "file": "core/store-outcome-overlap.test.ts",
    "why": "two threads on one database file, with real-time commit offsets",
    "budget_s": 15
  },
  {
    "file": "core/store-auto-reply-race.test.ts",
    "why": "two processes store an auto reply for the same claimed ask, 100 rounds",
    "budget_s": 45
  },
  {
    "file": "core/store-answer-claim-overlap.test.ts",
    "why": "two threads on one database file claim the same answerer batch",
    "budget_s": 25
  },
  {
    "file": "core/locks.test.ts",
    "why": "real processes contend for real flock locks",
    "budget_s": 10
  },
  {
    "file": "core/run.test.ts",
    "why": "tests the process runner itself: real children, groups and pipes",
    "budget_s": 1.5,
    "light": true
  },
  {
    "file": "core/store.test.ts",
    "why": "several processes open one SQLite database at once",
    "budget_s": 3
  },
  {
    "file": "gates/change.test.ts",
    "why": "reads diffs from a real git repository",
    "budget_s": 1.5,
    "light": true
  },
  {
    "file": "gates/review-metrics.test.ts",
    "why": "runs devd review twice and devd metrics in their own processes with a stub codex executable",
    "budget_s": 50
  },
  {
    "file": "gates/review-process.test.ts",
    "why": "runs devd review in its own process with a stub codex executable",
    "budget_s": 6
  },
  {
    "file": "gates/review-reply.test.ts",
    "why": "devd review reply checks commits in a real git repository and the next review reads its replies",
    "budget_s": 25
  },
  {
    "file": "gates/review-report.test.ts",
    "why": "devd review report runs the real entry point over a store seeded through the Store",
    "budget_s": 1,
    "light": true
  },
  {
    "file": "gates/review-waive-check.test.ts",
    "why": "the waiver check starts a real sh -c process, on HQ and from a worker, with a 1 s deadline; each CLI test can wait one 30 s check deadline",
    "budget_s": 35
  },
  {
    "file": "gates/review-waive.test.ts",
    "why": "the review gate reads a real git repository, and a worker review runs against the fake HQ",
    "budget_s": 5
  },
  {
    "file": "gates/review.test.ts",
    "why": "the review gate reads a real git repository",
    "budget_s": 4.5
  },
  {
    "file": "helpers/mox-1936-redaction.test.ts",
    "why": "six local child calls with 3 s limits plus setup and cleanup; scans an uncommitted disposable tree and changed lockfile",
    "budget_s": 25
  },
  {
    "file": "helpers/helpers.test.ts",
    "why": "proves the helpers that start real processes and nested bun test runs",
    "budget_s": 4
  },
  {
    "file": "helpers/await-started.test.ts",
    "why": "proves the fixture wait ends at its bound, names the file on a failure and fails at once when the writer has ended",
    "budget_s": 4
  },
  {
    "file": "helpers/unit-guard.test.ts",
    "why": "runs a fixture under the unit guard in its own bun process, and once without it",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "lint/biome-rules.test.ts",
    "why": "runs Biome on a fixture copy of the repo",
    "budget_s": 3
  },
  {
    "file": "lint/fixtures.test.ts",
    "why": "runs each lint check on a fixture copy of the repo",
    "budget_s": 44
  },
  {
    "file": "lint/job-group.test.ts",
    "why": "proves the job group kills the children of its jobs when it stops",
    "budget_s": 25,
    "light": true
  },
  {
    "file": "lint/hygiene.test.ts",
    "why": "runs the lint gate's test-hygiene check on fixture trees",
    "budget_s": 5
  },
  {
    "file": "machines/idle-intervals-process.test.ts",
    "why": "starts one real bun process that reads the idle minutes from a database file; one call with a 10 s deadline, plus the store setup, 15 s at the worst",
    "budget_s": 15
  },
  {
    "file": "machines/parallel-setup-clash.test.ts",
    "why": "starts two real tmux servers with one session id and socket name; two starts, two checks and one cleanup of 5 s each, 25 s at the worst",
    "budget_s": 30,
    "light": true
  },
  {
    "file": "machines/sweep-live.test.ts",
    "why": "starts a real tmux server and a real nohup process, and lists them with the real worker listing; its six tests wait 100 s in turn at the worst",
    "budget_s": 105,
    "light": true
  },
  {
    "file": "machines/sweep-stack.test.ts",
    "why": "starts a real tmux server and runs devd worker live in process for two machines; builds the worker git template, 90 s at the worst, and waits 30 s more",
    "budget_s": 125,
    "light": true
  },
  {
    "file": "machines/slots-concurrent.test.ts",
    "why": "two takers race for one slot; waits on a handshake, two takes and the cleanup, 5 s each at the worst, 20 s in all",
    "budget_s": 30,
    "light": true
  },
  {
    "file": "machines/slots-old.test.ts",
    "why": "runs the old queue system's real bash ledger functions and a real flock lock against the new ledger",
    "budget_s": 50,
    "light": true
  },
  {
    "file": "machines/slots-mutations.test.ts",
    "why": "runs the guarding tests on mutated scratch copies of the repository, each in a real bun process",
    "budget_s": 100
  },
  {
    "file": "messages/tick-delivery-ownership.test.ts",
    "why": "runs the tell command against a durable store and checks that it does not launch delivery",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "messages/messages.test.ts",
    "why": "two devd processes answer one question against one SQLite file",
    "budget_s": 9
  },
  {
    "file": "messages/auto-address.test.ts",
    "why": "runs the devd command line against a real store",
    "budget_s": 6,
    "light": true
  },
  {
    "file": "messages/hq-quoting.test.ts",
    "why": "runs a local shell as the remote shell for the ssh command a worker sends to HQ",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "messages/stop-hook-batch.test.ts",
    "why": "runs the real hook entry point over a real store with a faked clock",
    "budget_s": 5
  },
  {
    "file": "messages/stop-hook-limits-children.test.ts",
    "why": "runs a real child and its descendant under the Stop hook and checks that both are killed at the limit",
    "budget_s": 20
  },
  {
    "file": "messages/stop-hook.test.ts",
    "why": "runs the compiled devd as hook processes and spawns an Engineer with real git",
    "budget_s": 7
  },
  {
    "file": "metrics/escalations.test.ts",
    "why": "reads disposable SQLite snapshots and exercises the offline CLI with a bounded child",
    "budget_s": 15
  },
  {
    "file": "metrics/metrics.test.ts",
    "why": "runs the real entry point against a fixture store",
    "budget_s": 3
  },
  {
    "file": "remote/probe-script.test.ts",
    "why": "runs the doctor probe script under a real sh with stub commands",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "remote/transport.test.ts",
    "why": "runs a stub ssh and real local programs through the transports",
    "budget_s": 1,
    "light": true
  },
  {
    "file": "scripts/budgets-4core.test.ts",
    "why": "reads the manifest and the 4-core fixture from disk and checks every budget",
    "budget_s": 2
  },
  {
    "file": "scripts/audit.test.ts",
    "why": "runs scripts/audit.sh with a controlled bun audit",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "scripts/drill.test.ts",
    "why": "runs scripts/drill/start.sh and fault.sh with stub devd, systemd-run, systemctl, gcloud, tmux and sudo",
    "budget_s": 16
  },
  {
    "file": "scripts/install.test.ts",
    "why": "runs scripts/install.sh with the compiled binary and small release fixtures",
    "budget_s": 16
  },
  {
    "file": "scripts/lint-budget.test.ts",
    "why": "runs scripts/lint.sh with a check that hangs past a 2 s budget",
    "budget_s": 5.5
  },
  {
    "file": "scripts/mutation-proof.test.ts",
    "why": "runs scripts/mutation-proof.sh on a small tree with real and fake checks",
    "budget_s": 3
  },
  {
    "file": "scripts/release.test.ts",
    "why": "runs scripts/release.sh, a real cross-target build, against a local origin",
    "budget_s": 12.5
  },
  {
    "file": "scripts/release-lock.test.ts",
    "why": "runs scripts/release.sh with fake git, bun and gh to check the host-wide lock; the longest chain is every test of the file at its run deadline: eight single runs of 5 s, one race of 12 s, a cleanup test of three runs of 5 s, and 5 s of setup (sum 72 s)",
    "budget_s": 75
  },
  {
    "file": "sessions/auth.test.ts",
    "why": "runs a stub claude executable to check for a real CLI",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "sessions/auto-resume-idle.test.ts",
    "why": "spawns Engineers with real git and runs devd tell, sessions and the Stop hook against the fake runner",
    "budget_s": 8
  },
  {
    "file": "sessions/resume-rate.test.ts",
    "why": "runs devd poll against the fake runner with a clock double to test the TL resume rate",
    "budget_s": 8,
    "light": true
  },
  {
    "file": "sessions/stopped-stays-stopped.test.ts",
    "why": "runs devd poll, sessions, tick and resume against the fake runner for a stopped TL and EM",
    "budget_s": 8
  },
  {
    "file": "sessions/auto-resume-poll.test.ts",
    "why": "spawns Engineers with real git and runs devd poll against the fake runner",
    "budget_s": 8
  },
  {
    "file": "sessions/card-text-refresh.test.ts",
    "why": "spawns Engineers with real git and runs devd review and devd resume against the fake tracker",
    "budget_s": 8
  },
  {
    "file": "sessions/resume-reopened.test.ts",
    "why": "runs devd resume with fake git, tracker and runner for a reopened landed card; no waits",
    "budget_s": 1,
    "light": true
  },
  {
    "file": "sessions/spawn-landed.test.ts",
    "why": "spawns Engineers with real git against the fake tracker to check the landed-card refusal",
    "budget_s": 8
  },
  {
    "file": "sessions/spawn-migration.test.ts",
    "why": "spawns Engineers with real git against the fake tracker to check the store-migration refusal",
    "budget_s": 8
  },
  {
    "file": "sessions/spawn-decided.test.ts",
    "why": "spawns Engineers with real git against the fake tracker to check the malformed Decided refusal",
    "budget_s": 8
  },
  {
    "file": "sessions/auto-resume-wake.test.ts",
    "why": "runs automatic resumes against a fake provider, a fake transport and a supervised clock",
    "budget_s": 2
  },
  {
    "file": "sessions/auto-resume.test.ts",
    "why": "spawns Engineers with real git and runs devd tell and devd sessions against the fake runner",
    "budget_s": 8
  },
  {
    "file": "sessions/card-moves.test.ts",
    "why": "spawn and review move cards against a real git repository",
    "budget_s": 3
  },
  {
    "file": "sessions/done-detach.test.ts",
    "why": "devd done from inside a real session process group, detached cleanup",
    "budget_s": 2
  },
  {
    "file": "sessions/done-unit-cleanup.test.ts",
    "why": "real systemd user units with a real tmux server and child, stopped through the local runner and the worker verb; the longest test waits on 2 starts, 9 probes of 5 s and one 30 s cleanup, 85 s in all",
    "budget_s": 90
  },
  {
    "file": "sessions/done.test.ts",
    "why": "devd done removes real git worktrees and branches",
    "budget_s": 10.5
  },
  {
    "file": "sessions/idle.test.ts",
    "why": "runs devd sessions against the fake runner and a real store",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "cli/card-ready-spawn.test.ts",
    "why": "an Engineer start makes a real git worktree; two cards, each with a move and a spawn, and the runner is faked",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "sessions/landed-cleanup.test.ts",
    "why": "devd sessions removes the clean worktrees of landed cards",
    "budget_s": 3.5
  },
  {
    "file": "sessions/launch-effort-inherit.test.ts",
    "why": "runs a fake claude executable as a real child with the launch's env and argv to read the effective effort",
    "budget_s": 3
  },
  {
    "file": "sessions/launch-effort-engineer.test.ts",
    "why": "an Engineer start makes a real git worktree; the git children each have a 60 s deadline and the runner is faked",
    "budget_s": 3
  },
  {
    "file": "sessions/launch-effort-class.test.ts",
    "why": "an Engineer start makes a real git worktree; the worktree git calls have a 0.5 s deadline, the fixture, preflight and manifest git calls keep their own 30 s, 60 s and 10 s deadlines and the runner is faked",
    "budget_s": 130
  },
  {
    "file": "sessions/launch-model-engineer.test.ts",
    "why": "an Engineer start makes a real git worktree; the worktree git calls have a 0.5 s deadline, the fixture, preflight and manifest git calls keep their own 30 s, 60 s and 10 s deadlines and the runner is faked",
    "budget_s": 130
  },
  {
    "file": "sessions/lifecycle.test.ts",
    "why": "spawn, stop and resume against a real git repository and worktrees",
    "budget_s": 5
  },
  {
    "file": "sessions/macos-detach-survives.test.ts",
    "why": "a real devd call detaches a child, exits, and the child stays alive in a session of its own",
    "budget_s": 10
  },
  {
    "file": "sessions/macos-launcher-run.test.ts",
    "why": "runs the real macOS launcher in a shell with a fake claude to check the registry line, the arguments and a failed write",
    "budget_s": 8,
    "light": true
  },
  {
    "file": "sessions/macos-start-log.test.ts",
    "why": "runs the macOS launch through a real shell with a fake tmux script to check that its stderr reaches the log",
    "budget_s": 8,
    "light": true
  },
  {
    "file": "sessions/resume-authority.test.ts",
    "why": "runs resume, inbox and hooks with a fake runner and disposable sessions",
    "budget_s": 8
  },
  {
    "file": "sessions/owner-prompt.test.ts",
    "why": "spawns Engineers with real git and runs the UserPromptSubmit hook against the fake runner",
    "budget_s": 8
  },
  {
    "file": "sessions/run-manifest-spawn.test.ts",
    "why": "real git worktrees under a spawn that stores its run manifest",
    "budget_s": 130,
    "light": true
  },
  {
    "file": "sessions/preflight-git.test.ts",
    "why": "a real repo with a git executable that cannot start",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "sessions/preflight.test.ts",
    "why": "real git repos and worktrees, with a fake host and setup runner",
    "budget_s": 6
  },
  {
    "file": "sessions/spawn-card-stamp.test.ts",
    "why": "spawns an Engineer in a real git repository and reads the stored card stamp",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "sessions/spawn-brief-file.test.ts",
    "why": "spawn writes a long card text to a brief file in the devd home, in a real git repository",
    "budget_s": 3
  },
  {
    "file": "sessions/spawn-brief.test.ts",
    "why": "spawn reads the card and builds the Engineer's first message in a real git repository",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "sessions/remote-lifecycle.test.ts",
    "why": "refreshes, stops and resumes sessions on another machine through a fake worker and a real store",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "tick/tl-wake.test.ts",
    "why": "runs tick passes on a real store and fake tracker and checks which stopped card the TL wake names; waits on the fake clock only",
    "budget_s": 1,
    "light": true
  },
  {
    "file": "tick/waiting-wake.test.ts",
    "why": "runs tick passes on a real store with a scripted pane and checks one EM message across five fake minutes; waits on the fake clock only",
    "budget_s": 1,
    "light": true
  },
  {
    "file": "tick/resume-wake.test.ts",
    "why": "runs the tick resume rule against the scripted session runner, which starts real devd hook processes elsewhere",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "sessions/resume-wake.test.ts",
    "why": "resumes start a stopped machine first, through a fake provider, transport and worker",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "sessions/spawn-engineers-flag.test.ts",
    "why": "runs spawnSession with a fake runner and worker; no real deadline is awaited, the longest chain is the 10 s test timeout",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "sessions/machine-ensure-sync.test.ts",
    "why": "places an Engineer through the CLI wake step with a fake provider, transport and worker; no real waits",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "sessions/spawn-stale-worker.test.ts",
    "why": "spawns an Engineer over fake workers that print different devd versions",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "sessions/spawn-remote.test.ts",
    "why": "spawns an Engineer on another machine through a fake worker, and on hq against a real git repository",
    "budget_s": 4
  },
  {
    "file": "sessions/spawn-reconcile.test.ts",
    "why": "spawn against a real git repository and worktrees, with sessions that ended",
    "budget_s": 3.5
  },
  {
    "file": "sessions/worker-start.test.ts",
    "why": "worker start makes real git worktrees and takes the real sessions file lock",
    "budget_s": 4
  },
  {
    "file": "sessions/worker-stop-left-unit.test.ts",
    "why": "worker verbs on a started session take the real sessions file lock; the waits run on a virtual clock, so no test waits in real time",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "sessions/worker-verbs.test.ts",
    "why": "worker verbs start sessions in real git worktrees and take the real sessions file lock",
    "budget_s": 7.5
  },
  {
    "file": "sessions/send-keys-fakes.test.ts",
    "why": "the fake runner is built on the helper that runs devd as a child process",
    "budget_s": 2,
    "light": true
  },
  {
    "file": "sessions/spawn.test.ts",
    "why": "spawn makes real git worktrees and runs the plugin hooks",
    "budget_s": 4
  },
  {
    "file": "sessions/stalled-verify.test.ts",
    "why": "spawns Engineers with real git and runs devd poll against the fake runner",
    "budget_s": 6
  },
  {
    "file": "sessions/stalled-verify-dead.test.ts",
    "why": "runs real sh processes (an exited pid, a SIGKILLed verify) and a poll pass against a real git repo",
    "budget_s": 6,
    "light": true
  },
  {
    "file": "sessions/pane-check-poll.test.ts",
    "why": "spawns a TL and an Engineer with real git and runs devd poll 18 times against the fake runner",
    "budget_s": 8
  },
  {
    "file": "sessions/poll-single-classifier.test.ts",
    "why": "runs poll on disposable sessions with a fake classifier to guard against duplicate calls",
    "budget_s": 4
  },
  {
    "file": "sessions/settled-ask-wake.test.ts",
    "why": "spawns a TL with real git and runs devd poll against the fake runner",
    "budget_s": 5
  },
  {
    "file": "sessions/stalled-wake.test.ts",
    "why": "spawns a TL, an EM and an Engineer with real git and runs devd poll against the fake runner",
    "budget_s": 7
  },
  {
    "file": "sessions/trust.test.ts",
    "why": "real processes write one Claude config file at once",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "sessions/versions.test.ts",
    "why": "real git repos and real fake bun and devd programs on a session PATH",
    "budget_s": 3
  },
  {
    "file": "sessions/worktrees.test.ts",
    "why": "devd worktree lists and removes real git worktrees",
    "budget_s": 6
  },
  {
    "file": "ship/keyless.test.ts",
    "why": "review and ship inside a session, against real git repositories and a git-backed fake code host",
    "budget_s": 3
  },
  {
    "file": "ship/quality-judge-ship.test.ts",
    "why": "up to two ship calls per test over a real git repository, with a fake judge; the longest chain of waits is two 30 s ship deadlines plus setup git children",
    "budget_s": 90
  },
  {
    "file": "ship/rebase-conflict.test.ts",
    "why": "a rebase conflict in a real git repository names its files in the refusal",
    "budget_s": 60
  },
  {
    "file": "ship/ship-hq-ledger.test.ts",
    "why": "ship against real git repositories with the fake HQ answering the landing calls",
    "budget_s": 2
  },
  {
    "file": "ship/ship-api.test.ts",
    "why": "ship against real git repositories, with the ship deadline on a fake clock",
    "budget_s": 3
  },
  {
    "file": "ship/ship-closes-blocked-session.test.ts",
    "why": "ship against a real git repository, then the landed card's blocked Engineer session reads done",
    "budget_s": 15
  },
  {
    "file": "ship/ship-tl-waiver.test.ts",
    "why": "devd ship reads a real git repository; a pending, removed or kept TL waiver decides the gate",
    "budget_s": 40
  },
  {
    "file": "ship/ship.test.ts",
    "why": "ship against real git repositories and a git-backed fake code host",
    "budget_s": 9
  },
  {
    "file": "vcs/github-ship-checks.test.ts",
    "why": "ship against real git repositories and a stub gh executable, with the ship deadline on a fake clock",
    "budget_s": 25
  },
  {
    "file": "vcs/github.test.ts",
    "why": "the GitHub host runs a stub gh executable",
    "budget_s": 1.5,
    "light": true
  },
  {
    "file": "vcs/patch-id.test.ts",
    "why": "builds a temporary real git repository and runs git diff and patch-id",
    "budget_s": 20,
    "light": true
  },
  {
    "file": "verify/dead-row-release.test.ts",
    "why": "four real worker processes release one dead verify row at once against one store file; one race deadline of 30 s at the worst",
    "budget_s": 35,
    "light": true
  },
  {
    "file": "verify/gate.test.ts",
    "why": "devd verify takes a machine-wide lock; two real worker processes run it in git worktrees",
    "budget_s": 15
  },
  {
    "file": "verify/marker.test.ts",
    "why": "devd verify runs real lint commands in git worktrees",
    "budget_s": 15,
    "light": true
  },
  {
    "file": "verify/marker-pid.test.ts",
    "why": "starts a real sh process and uses its pid after it exits",
    "budget_s": 5,
    "light": true
  },
  {
    "file": "verify/load.test.ts",
    "why": "devd verify runs a real test command in a git worktree and reads the load figures it writes",
    "budget_s": 125
  },
  {
    "file": "verify/overrun-hq.test.ts",
    "why": "runs devd verify on a worker against the fake HQ, with a real git worktree and a real test command",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "verify/overrun.test.ts",
    "why": "devd verify runs real lint and test commands in git worktrees, and one real bun check",
    "budget_s": 15
  },
  {
    "file": "verify/base-flag.test.ts",
    "why": "devd verify --base runs the base side of the fix check at a given commit for a card whose fix is already on main",
    "budget_s": 130,
    "light": true
  },
  {
    "file": "verify/base-border.test.ts",
    "why": "git worktrees: 3 s template + 41.5 s existing test + 77.25 s pytest test + 5 s shared cleanup = 126.75 s",
    "budget_s": 130,
    "light": true
  },
  {
    "file": "verify/over-budget-load.test.ts",
    "why": "devd verify runs real lint and test steps in a git repo to classify a step that ends over its budget on a loaded host",
    "budget_s": 130
  },
  {
    "file": "verify/verify.test.ts",
    "why": "existing 15 s file budget plus a 30 s clone ownership test and 10 s cleanup margin",
    "budget_s": 55
  },
  {
    "file": "verify/targeted-cmd-run.test.ts",
    "why": "runs the rendered targeted test arguments through the real process runner; one run with a 10 s deadline",
    "budget_s": 15,
    "light": true
  },
  {
    "file": "verify/verify-hq-events.test.ts",
    "why": "runs devd verify on a worker against the fake HQ, with real git worktrees",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "gates/outcome-events.test.ts",
    "why": "runs devd review, review spec and review waive against a real git repository; no waits besides git children",
    "budget_s": 8,
    "light": true
  },
  {
    "file": "gates/review-hq.test.ts",
    "why": "runs devd review on a worker against the fake HQ, with real git for the change and its key",
    "budget_s": 8
  },
  {
    "file": "ship/ship-hq.test.ts",
    "why": "runs devd ship on a worker against the fake HQ, with real git and a local bare remote",
    "budget_s": 8
  },
  {
    "file": "sessions/role-prompts.test.ts",
    "why": "spawns each role with real git and resumes it twice against the fake runner",
    "budget_s": 10
  },
  {
    "file": "cli/release-run-entry.test.ts",
    "why": "runs the real entry point as a child process for the argument refusals of release run",
    "budget_s": 12
  },
  {
    "file": "tick/release-run.test.ts",
    "why": "real git clones, a real tick process and a real detached release process held open by a gate file",
    "budget_s": 125
  },
  {
    "file": "core/store-release-result-race.test.ts",
    "why": "two worker threads open one db file and race to append the same release result behind a barrier",
    "budget_s": 20,
    "light": true
  },
  {
    "file": "cli/release-retry-exec.test.ts",
    "why": "runs the real release-exec command with a stub release.sh for attempts 1 to 3 of one version",
    "budget_s": 35,
    "light": true
  },
  {
    "file": "scripts/test-run-unit-args.test.ts",
    "why": "runs the real gate script with a recording bun stub in the main and the measure path",
    "budget_s": 8
  },
  {
    "file": "scripts/test-run-cpu-share.test.ts",
    "why": "one shell sources the real gate script in lib mode and calls cpu_share and over_half; one call bounded at 20 s plus the sourcing, which runs the limits helper",
    "budget_s": 25
  },
  {
    "file": "scripts/test-run-slots.test.ts",
    "why": "sources the real gate script in lib mode and runs fixture processes in two overlapping slots; barrier bound 20 s per pair",
    "budget_s": 110
  },
  {
    "file": "scripts/test-run-fast-refusal.test.ts",
    "why": "runs the real gate script on a stub clock and stub load; three calls, each cut off at 20 s; four sequential calls of 20 s plus 10 s of setup; the ceiling test makes two (50 s timeout)",
    "budget_s": 90
  },
  {
    "file": "scripts/test-run-hook.test.ts",
    "why": "sources the real gate script in lib mode, and runs it once on a tree with a fixture bun, and fails a real child that never ends at the bound",
    "budget_s": 80
  },
  {
    "file": "claude-login.test.ts",
    "why": "runs the login preflight against fake claude executables, two of them hung until the helper kills them",
    "budget_s": 8
  },
  {
    "file": "cli/spec-cap-routing.test.ts",
    "why": "runs the real spec review to the cap against a test database and reads the inboxes; one race with two 2 s deadlines",
    "budget_s": 10
  },
  {
    "file": "cli/review-spec-codex-process.test.ts",
    "why": "runs the public spec command twelve times with a disposable store and fake codex; twelve sequential 5 s child deadlines total 60 s, plus 10 s for setup and cleanup",
    "budget_s": 85
  },
  {
    "file": "cli/review-spec-cap-binary.test.ts",
    "why": "runs the compiled devd binary on a capped card with stub reviewers; a 120 s compile when it is the first to build the binary, one 5 s child deadline, never reached; the child deadline is 5 s, so the chain is 125 s",
    "budget_s": 130
  },
  {
    "file": "cli/repeat-ask-binary.test.ts",
    "why": "runs the compiled devd binary for an ask, an answer, a repeated ask and two inbox reads; the gate builds the binary, five 10 s child deadlines, never reached, so the chain is 50 s plus setup",
    "budget_s": 130
  },
  {
    "file": "cli/message-refusals.test.ts",
    "why": "runs the compiled devd binary for ten refused sends at once; a 120 s compile when it is the first to build the binary, children start in batches of one per core, each under a 60 s hang guard, never reached on a good run, so the expected run is the 120 s compile plus a few seconds of calls",
    "budget_s": 130
  },
  {
    "file": "cli/review-spec-proof-class.test.ts",
    "why": "runs the real spec review five times on cards with a bad tag or host, with a fake reviewer; no waits",
    "budget_s": 5
  },
  {
    "file": "cli/review-spec-override.test.ts",
    "why": "starts a real stub executable for each case of the spec review override; one 60 s command deadline per test, never reached",
    "budget_s": 70
  },
  {
    "file": "core/store-answer-contention.test.ts",
    "why": "two real processes on one database, one holding the write lock on a gate file",
    "budget_s": 10
  },
  {
    "file": "cli/decision-processes.test.ts",
    "why": "ten real devd decision add processes at once on one decisions file and its lock",
    "budget_s": 40
  },
  {
    "file": "cli/card-next-persist.test.ts",
    "why": "real commands on a database file that the store reopens between calls",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "tick/verify-reset-tick.test.ts",
    "why": "runs the real tick entry point and a real verify start on one database",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "cli/groom-wake-config.test.ts",
    "why": "real config set command on one config file, then a wake pass that reads it",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "cli/rank-keys-live.test.ts",
    "why": "real config set and card list commands on one config file in one process",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "messages/coordination-crossflow.test.ts",
    "why": "runs message delivery, held work and delegation through commands on a real git fixture with a scripted runner",
    "budget_s": 2
  },
  {
    "file": "messages/tl-start-replay.test.ts",
    "why": "the real spawn command starts three TL sessions on one database, with a fake runner",
    "budget_s": 5
  },
  {
    "file": "cli/inbox-wait.test.ts",
    "why": "real devd processes hold and lose the per-session wait lock; real-time deadlines",
    "budget_s": 30
  },
  {
    "file": "pmv/stored-verify-landed-tree.test.ts",
    "why": "runs a real devd verify on the landed tree of a temporary git repo, then reads the stored record the way pmv does; one verify is 2 commands at 5 s: 10 s; 4 fixture git calls at 10 s: 40 s; the lookup makes 2 rev-parse calls at 30 s: 60 s; 110 s and 10 s of cleanup in all",
    "budget_s": 120
  },
  {
    "file": "pmv/pmv-merge-notice.test.ts",
    "why": "two devd pmv commands in process on one database file; no waits, no child process, no real git",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "pmv/pending-dependency.test.ts",
    "why": "one test runs the pmv command, the tick rule and the closeout step in process on one database file that a second store object reopens; no waits, no child process, no real git",
    "budget_s": 3,
    "light": true
  },
  {
    "file": "poll/owner-listen.test.ts",
    "why": "the real devd poll --listen process against a fake Telegram server and a real tmux pane, killed with kill -9",
    "budget_s": 60
  },
  {
    "file": "poll/owner-blocker-reminder-loop.test.ts",
    "why": "the production owner push loop on a fake clock, waiting up to 5000 event-loop turns three times",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "sessions/stuck-frees-slot.test.ts",
    "why": "real git worktrees and commands on a database file; the stop wait runs on a fake clock",
    "budget_s": 4,
    "light": true
  },
  {
    "file": "cli/improve-apply-processes.test.ts",
    "why": "two real command processes run one after the other on one devd home, so the link file is read from disk by a new process",
    "budget_s": 12
  },
  {
    "file": "sessions/sessions-hq-shape.test.ts",
    "why": "runs devd sessions through the command entry point on a store with the row counts of HQ; the pre-fix run took 80 s; each run has a 90 s hang guard, never reached, and the file chains at most three such runs and the fixture build, so 130 s",
    "budget_s": 130
  },
  {
    "file": "cli/source-run-store-guard.test.ts",
    "why": "runs devd from source under real bun against stores of three schema versions",
    "budget_s": 70
  },
  {
    "file": "scripts/test-run-admission.test.ts",
    "why": "runs the real gate script on a stub clock; two calls in one test, each cut off at 20 s, plus 10 s of setup",
    "budget_s": 60
  },
  {
    "file": "scripts/test-run-binary-cache.test.ts",
    "why": "runs the real gate script with a stub build, cases at once; the longest case makes three calls, each cut off at 20 s, plus 10 s of setup (70 s)",
    "budget_s": 80
  },
  {
    "file": "scripts/test-run-busy-order.test.ts",
    "why": "runs the real gate script once on a stub file, with a 20 s wait for its start and a 6 s ceiling",
    "budget_s": 30
  },
  {
    "file": "scripts/test-run-order.test.ts",
    "why": "runs the real gate script twice on stub files, each call cut off at 20 s, plus 10 s of setup",
    "budget_s": 60
  },
  {
    "file": "scripts/test-run-batch.test.ts",
    "why": "runs the real gate script on fake trees, cases at once; the longest case makes two calls, each cut off at 20 s, plus 10 s of setup (50 s); the full-inventory case makes one gate call under a 60 s deadline plus git init and setup (75 s)",
    "budget_s": 80
  },
  {
    "file": "scripts/test-run-part1.test.ts",
    "why": "runs scripts/test-run.sh with fake bun commands, fake /proc snapshots and real deadline kills (part of the former single file)",
    "budget_s": 45
  },
  {
    "file": "scripts/test-run-part2.test.ts",
    "why": "runs scripts/test-run.sh with fake bun commands, fake /proc snapshots and real deadline kills (part of the former single file)",
    "budget_s": 45
  },
  {
    "file": "scripts/test-run-part3.test.ts",
    "why": "runs scripts/test-run.sh with fake bun commands, fake /proc snapshots and real deadline kills (part of the former single file)",
    "budget_s": 45
  },
  {
    "file": "scripts/test-run-silent-failure.test.ts",
    "why": "sources scripts/test-run.sh and checks the output tail it prints for a file that fails with no failing test named",
    "budget_s": 80
  },
  {
    "file": "scripts/test-run-attempt-report.test.ts",
    "why": "runs scripts/test-run.sh on fake test trees to check that each attempt keeps its reports and that a failed run names its failing files",
    "budget_s": 60
  },
  {
    "file": "scripts/test-run-why.test.ts",
    "why": "runs scripts/test-run.sh on fake test trees to check the failure reason it reports",
    "budget_s": 25
  },
  {
    "file": "scripts/test-run-part4.test.ts",
    "why": "runs scripts/test-run.sh with fake bun commands, fake /proc snapshots and real deadline kills (part of the former single file)",
    "budget_s": 45
  },
  {
    "file": "scripts/test-run-part5.test.ts",
    "why": "runs scripts/test-run.sh with fake bun commands, fake /proc snapshots and real deadline kills (part of the former single file)",
    "budget_s": 45
  },
  {
    "file": "lint/gitleaks-range.test.ts",
    "why": "runs scripts/lint.sh gitleaks on a fixture repo with two secrets in its history; thirteen git calls of 5 s and three lints of 15 s, plus 10 s of setup (120 s)",
    "budget_s": 125
  },
  {
    "file": "verify/gate-stamp.test.ts",
    "why": "pre-runs the stamp writer and the gate script on a fixture repo, then runs repoCommand; ten commands of 10 s in the longest chain plus 10 s of setup (110 s)",
    "budget_s": 120
  },
  {
    "file": "scripts/test-run-baseline-source.test.ts",
    "why": "reads the original test file with git show at the baseline commit and compares its tests with the baseline; one git call of 20 s plus 10 s of setup",
    "budget_s": 40
  },
  {
    "file": "ship/two-stage-gate.test.ts",
    "why": "one real git repository and one ship call per test; the ship gate reads the stored verify stages and reviews",
    "budget_s": 120
  },
  {
    "file": "ship/after-clean-rebase.test.ts",
    "why": "two clean rebases, verify and a merge on real git repositories and a git-backed fake code host",
    "budget_s": 120
  },
  {
    "file": "tick/triage-pass.test.ts",
    "why": "runs tick audit passes on a store file that a new store object reopens, with a scripted pane source and a registered fake provider; waits on the fake clock only",
    "budget_s": 5,
    "light": true
  },
  {
    "file": "sessions/session-secret.test.ts",
    "why": "starts a session through the production spawn path and runs the unit command's loader as a real sh and env child; the longest test starts two sessions, so two 10 s child deadlines plus under 1 s of setup",
    "budget_s": 30
  },
  {
    "file": "sessions/remote-start-secret-hash.test.ts",
    "why": "a remote start runs the worker CLI in process, which makes a real git worktree and takes the real sessions file lock; the git deadline is set to 150 ms in the test, so the longest chain of waits is 3 starts of at most 5 git children: 2.25 s, under the budget",
    "budget_s": 4
  },
  {
    "file": "sessions/resume-new-secret.test.ts",
    "why": "a resume on a worker and a relocate start run the worker CLI in process, which makes a real git worktree and takes the real sessions file lock; each child has a 10 s deadline and the git deadline is 150 ms, so the longest chain of waits is a relocate start of 2 host commands and 1 unit probe (30 s) plus at most 5 worker git children (0.75 s): 30.75 s, under the budget",
    "budget_s": 12
  },
  {
    "file": "sessions/done-handoff-secret-file.test.ts",
    "why": "runs the unit command's secret loader of a detach as a real sh and env child; the longest test makes one 5 s child call, plus under 1 s of setup",
    "budget_s": 10
  },
  {
    "file": "lint/gitignore-test-gate-files.test.ts",
    "why": "runs git init and four git check-ignore calls in a temp repo; each has a 2 s limit, so the longest chain is 10 s, plus under 1 s of setup",
    "budget_s": 12
  },
  {
    "file": "ship/clean-rebase-biome.test.ts",
    "why": "runs the real biome binary on the clean-rebase record; one call cut off at 15 s plus 5 s of setup (20 s)",
    "budget_s": 25
  },
  {
    "file": "cli/tl-wakes.test.ts",
    "why": "runs the compiled devd binary for the TL hook and for devd wakes on a scratch home",
    "budget_s": 130
  },
  {
    "file": "sessions/spawn-card-class.test.ts",
    "why": "real git worktrees under a spawn that sets the card class from the saved text",
    "budget_s": 130,
    "light": true
  },
  {
    "file": "tick/done-moved-events-cli.test.ts",
    "why": "the real Done step on a database file, then the real events command reading it",
    "budget_s": 5,
    "light": true
  },
  {
    "file": "metrics/verify-causes-command.test.ts",
    "why": "runs the real entry point against a fixture store",
    "budget_s": 25
  },
  {
    "file": "verify/attempt-tree.test.ts",
    "why": "runs real git in a fixture repo and the verify entry point",
    "budget_s": 40
  },
  {
    "file": "cli/owner-prompt-engineer.test.ts",
    "why": "an Engineer owner prompt through the command entry point on a worker and an HQ database file, over a fake transport",
    "budget_s": 5,
    "light": true
  },
  {
    "file": "eval/role.test.ts",
    "why": "runs stub claude and fake devd shell processes through the devd eval role entry point",
    "budget_s": 12
  },
  {
    "file": "cli/replay-set-cli.test.ts",
    "why": "starts the real devd entry point as two child processes on a database file and a replay set file in a new devd home, and runs the command entry point in process for the refusals",
    "budget_s": 20
  },
  {
    "file": "core/manager-executor.test.ts",
    "why": "real argv and group cleanup: three 1 s command deadlines, three 1 s drain bounds and a 1 s survivor poll, with 2 s test margin and 1 s file margin",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "core/manager-executor-escaped.test.ts",
    "why": "escaped pipe fixture: 3.5 s watchdog, 0.5 s survivor poll and 2 s cleanup, with 2 s test margin and 2 s file margin",
    "budget_s": 10,
    "light": true
  },
  {
    "file": "scripts/test-gate.test.ts",
    "why": "runs the affected gate with real Bun and Git histories and a recording supervisor",
    "budget_s": 10
  },
  {
    "file": "vcs/check-file-untracked.test.ts",
    "why": "one local clone, two git status calls and a checkout; six git calls with a 3 s deadline each are 18 s worst case, plus 2 s for setup and cleanup",
    "budget_s": 25
  },
  {
    "file": "scripts/test-run-soft-total.test.ts",
    "why": "runs scripts/test-run.sh with fake bun commands and a fake clock; longest chain in one test: a 10 s bounded wait for the file, then two gate runs with a 30 s deadline each (70 s), plus setup under 20 s",
    "budget_s": 90
  },
  {
    "file": "cli/sessions-unreachable-clear.test.ts",
    "why": "runs the compiled devd sessions --json as a child on a disposable store after a sweep; 95 s compile + 15 s child + 10 s cleanup = 120 s",
    "budget_s": 125
  },
  {
    "file": "cli/tick-canceled-engineer.test.ts",
    "why": "runs the production tick entry point against a real store and the scripted session runner",
    "budget_s": 2,
    "light": true
  }
]
```

### test/integration/scripts/release-lock.test.ts

```
/**
 * The host-wide lock of scripts/release.sh. A fake `git`, `bun` and `gh` on PATH record
 * every call, so a refused run shows an empty record. Nothing here runs a real check.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, execHeld, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The longest one run of the script may take: it only runs shell stubs. */
const RUN_MS = 5_000;
/** The two-copy test: the fake git holds at most 8 s, so its runs get more. */
const RACE_MS = 12_000;
/** The longest the two-copy test waits for the winner (the fake git holds at most 8 s) to reach its first check. */
/** Slack for the fixture setup and the removal of the temporary directories. */
const CLEANUP_MS = 5_000;
const WAIT_MS = 5_000;
const VERSION = "1.2.3";

type Rig = {
  dir: string;
  lock: string;
  calls: string;
  env: Record<string, string>;
  base: Record<string, string>;
};

/** Fake git, bun and gh. FAKE_GIT_DIRTY, FAKE_GIT_HOLD (a file to wait for) and FAKE_LINT steer them. */
function rig(): Rig {
  const dir = tempDir("devd-release-lock-");
  const stubs = join(dir, "stubs");
  const work = join(dir, "work");
  mkdirSync(stubs);
  mkdirSync(work);
  const calls = join(dir, "calls.log");
  const scripts = join(dir, "scripts");
  mkdirSync(scripts);
  writeFileSync(
    join(scripts, "release.sh"),
    readFileSync(join(REPO_ROOT, "scripts", "release.sh"), "utf8"),
  );
  writeFileSync(
    join(stubs, "git"),
    `#!/bin/sh
echo "git $*" >> "${calls}"
if [ -n "\${FAKE_GIT_HOLD:-}" ] && [ "$*" = "rev-parse --show-toplevel" ]; then
  echo "holding" >> "${calls}.hold"
  i=0; while [ ! -e "$FAKE_GIT_HOLD" ] && [ $i -lt 160 ]; do sleep 0.05; i=$((i+1)); done
fi
case "$*" in
  "rev-parse --show-toplevel") echo "${work}" ;;
  "status --porcelain") [ -n "\${FAKE_GIT_DIRTY:-}" ] && echo " M file" ; exit 0 ;;
  "rev-parse -q --verify refs/tags/"*) exit 1 ;;
  "rev-parse HEAD"|"rev-parse -q --verify refs/remotes/origin/main") echo abc123 ;;
  *) exit 0 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(stubs, "bun"),
    `#!/bin/sh
echo "bun $*" >> "${calls}"
case "$*" in
  "run lint") [ -n "\${FAKE_LINT_FAIL:-}" ] && { echo "lint broke"; exit 7; }; exit 0 ;;
  "run test:gate") exit 0 ;;
  -e*) echo ${VERSION} ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(stubs, "gh"), `#!/bin/sh\necho "gh $*" >> "${calls}"\n`, { mode: 0o755 });
  const lock = join(dir, "release.lock");
  const base = {
    PATH: withPath(stubs),
    DEVD_RELEASE_LOCK_DIR: lock,
    DEVD_RELEASE_BUILD_CMD: 'echo stub > "$1"',
  };
  return { dir, lock, calls, base, env: childEnv(join(dir, "home"), base) };
}

async function run(r: Rig, extra: Record<string, string> = {}) {
  const res = await exec({
    cmd: "bash",
    args: [join(r.dir, "scripts", "release.sh"), VERSION],
    purpose: "test: release.sh lock",
    timeoutMs: RUN_MS,
    cwd: r.dir,
    env: childEnv(join(r.dir, "home"), { ...r.base, ...extra }),
  });
  return { code: res.exitCode, output: `${res.stdout}\n${res.stderr}` };
}

/** The full refusal text of the lock, with the lock path and the holder note. */
const refusal = (r: Rig, holder: string) =>
  `release.sh: could not take the release lock ${r.lock}: another release may be running; if none is, remove that directory (${holder})`;

const recorded = (r: Rig) => (existsSync(r.calls) ? readFileSync(r.calls, "utf8") : "");

describe("scripts/release.sh lock", () => {
  test("refuses at once when a live process holds the lock, with no git or bun call", async () => {
    const r = rig();
    mkdirSync(r.lock);
    writeFileSync(join(r.lock, "pid"), `${process.pid}\n`);
    const { code, output } = await run(r);
    expect(code).toBe(1);
    expect(output).toContain(refusal(r, `pid ${process.pid}`));
    expect(recorded(r)).toBe("");
  });

  const pidFiles: ReadonlyArray<readonly [string, string | undefined]> = [
    ["missing", undefined],
    ["empty", ""],
    ["not digits", "abc\n"],
    ["digits then text", "123 abc\n"],
  ];
  for (const [name, content] of pidFiles) {
    test(`says pid unknown and keeps the lock when the pid file is ${name}`, async () => {
      const r = rig();
      mkdirSync(r.lock);
      if (content !== undefined) writeFileSync(join(r.lock, "pid"), content);
      const { code, output } = await run(r);
      expect(code).toBe(1);
      expect(output).toContain(refusal(r, "pid unknown"));
      expect(existsSync(r.lock)).toBe(true);
      expect(recorded(r)).toBe("");
    });
  }

  test("neither takes over nor removes a lock whose pid is dead", async () => {
    const r = rig();
    mkdirSync(r.lock);
    writeFileSync(join(r.lock, "pid"), "2147483646\n");
    const { code, output } = await run(r);
    expect(code).toBe(1);
    expect(output).toContain(
      refusal(r, "pid unknown").replace("(pid unknown)", "(pid 2147483646)"),
    );
    expect(existsSync(r.lock)).toBe(true);
    expect(recorded(r)).toBe("");
  });

  test("refuses when the lock directory cannot be made", async () => {
    const r = rig();
    const missing = join(r.dir, "no", "such", "x");
    const { code, output } = await run(r, { DEVD_RELEASE_LOCK_DIR: missing });
    expect(code).toBe(1);
    expect(output).toContain(
      `release.sh: could not take the release lock ${missing}: another release may be running; if none is, remove that directory (pid unknown)`,
    );
    expect(recorded(r)).toBe("");
  });

  test(
    "lets exactly one of two simultaneous runs reach its first check",
    async () => {
      const r = rig();
      const gate = join(r.dir, "release-hold");
      const env = childEnv(join(r.dir, "home"), { ...r.base, FAKE_GIT_HOLD: gate });
      const start = () =>
        execHeld({
          cmd: "bash",
          args: [join(r.dir, "scripts", "release.sh"), VERSION],
          purpose: "test: release.sh lock contender",
          timeoutMs: RACE_MS,
          cwd: r.dir,
          env,
        });
      const a = start();
      const b = start();
      try {
        const text = (o: { stdout: string; stderr: string }) => `${o.stdout}\n${o.stderr}`;
        // The loser exits on its own while the winner waits in its first git call.
        const first = await Promise.race([a.done, b.done]);
        expect(first.exitCode).toBe(1);
        expect(text(first)).toContain(refusal(r, "pid unknown").slice(0, -" (pid unknown)".length));
        await waitForFile(`${r.calls}.hold`, WAIT_MS);
        expect(recorded(r).trim().split("\n")).toEqual(["git rev-parse --show-toplevel"]);
        expect(existsSync(r.lock)).toBe(true);
        writeFileSync(gate, "");
        const both = await Promise.all([a.done, b.done]);
        const winner = both.filter((x) => x.exitCode === 0);
        expect(winner).toHaveLength(1);
        expect(
          both.filter((x) => text(x).includes("could not take the release lock")),
        ).toHaveLength(1);
        expect(
          recorded(r)
            .split("\n")
            .filter((l) => l === "bun run lint"),
        ).toHaveLength(1);
        expect(existsSync(r.lock)).toBe(false);
      } finally {
        await Promise.all([a.cancel(), b.cancel()]);
      }
    },
    RACE_MS,
  );

  test(
    "removes the lock after a success, a dirty-tree refusal and a failed check",
    async () => {
      const r = rig();
      const ok = await run(r);
      expect(ok.output).not.toContain("release.sh:");
      expect(ok.code).toBe(0);
      expect(recorded(r)).toContain("gh release create");
      expect(existsSync(r.lock)).toBe(false);

      const dirty = await run(r, { FAKE_GIT_DIRTY: "1" });
      expect(dirty.code).toBe(1);
      expect(dirty.output).toContain("the working tree is dirty");
      expect(existsSync(r.lock)).toBe(false);

      const failed = await run(r, { FAKE_LINT_FAIL: "1" });
      expect(failed.code).toBe(7);
      expect(existsSync(r.lock)).toBe(false);
    },
    3 * RUN_MS + CLEANUP_MS,
  );

  test("a refused contender leaves the holder's lock in place", async () => {
    const r = rig();
    mkdirSync(r.lock);
    writeFileSync(join(r.lock, "pid"), `${process.pid}\n`);
    await run(r);
    expect(readFileSync(join(r.lock, "pid"), "utf8")).toBe(`${process.pid}\n`);
  });
});
```

### test/integration/scripts/release.test.ts

```
/**
 * scripts/release.sh in a temp copy of the repo with a local bare `origin` and a stub
 * `gh` that records its arguments. A stub build command (DEVD_RELEASE_BUILD_CMD) stands in
 * for the compile, so no test here compiles; nothing reaches GitHub. A stub `bun` stands in for `bun run lint` and
 * `bun run test:gate` (FAKE_LINT and FAKE_GATE pick what each does) and passes every
 * other command to the real bun; it and the `gh` stub log the order of the steps.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { exec, PKG_VERSION, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

/** The longest one fixture git command may take. */
const GIT_MS = 30_000;
/** The longest release.sh may take: the stub build and a push. */
const RELEASE_MS = 240_000;
/**
 * The most git calls one test makes: fixture setup (the first test only: init twice, remote,
 * add, commit, push = 6), the reset (checkout, reset, clean, and one tag deleted in two
 * places = 5) and the test's own (a tag, a tag list, a rev-parse = 3).
 */
const GIT_CALLS = 6 + 5 + 3;
/** Git calls + release.sh + cleanup. */
const BUDGET = GIT_CALLS * GIT_MS + RELEASE_MS + 15_000;

/** The longest the real lint may take: its own budget is 60 s. */
const LINT_MS = 70_000;
/** The budget of the test that runs the real lint: one lint run and one gate-stamp call on top of BUDGET. */
const LINT_TEST_BUDGET = BUDGET + LINT_MS + GIT_MS;

/** What the stub build writes in place of a binary. */
const STUB_BINARY = `#!/bin/sh\necho ${PKG_VERSION}\n# stub devd binary`;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

type Repo = {
  dir: string;
  origin: string;
  ghLog: string;
  stepLog: string;
  home: string;
  stubs: string;
  base: Record<string, string>;
  env: Record<string, string>;
};

/**
 * The stub bun. `run lint` and `run test:gate` log their step and act on FAKE_LINT or
 * FAKE_GATE: pass, fail, exit3, begin (writes the real gate-begin file), commit (moves HEAD on) or checkout (moves HEAD to
 * another commit).
 */
function fakeBun(stepLog: string): string {
  return `#!/bin/sh
case "$*" in
  "run lint") step=lint; mode=\${FAKE_LINT:-pass} ;;
  "run test:gate") step=gate; mode=\${FAKE_GATE:-pass} ;;
  "build "*)
    for a in "$@"; do
      case "$a" in
        --target=*) target=\${a#--target=} ;;
        --outfile) next=1 ;;
        *) [ "\${next:-}" = 1 ] && { out=$a; next=0; } ;;
      esac
    done
    [ "$target" = "\${FAKE_BUN_FAIL_TARGET:-}" ] && { echo "build broke for $target"; exit 9; }
    printf 'bun built %s\\n' "$target" > "$out"
    exit 0 ;;
  *) exec "${process.execPath}" "$@" ;;
esac
echo "$step" >> "${stepLog}"
case "$mode" in
  fail) echo "$step broke"; exit 7 ;;
  exit3) echo "$step host busy"; exit 3 ;;
  list) echo "$step .devd: $(ls .devd | tr '\\n' ' ')" >> "${stepLog}" ;;
  begin) "${process.execPath}" scripts/gate-stamp.ts begin "$([ "$step" = gate ] && echo test || echo lint)"; echo "$step .devd: $(ls .devd | tr '\\n' ' ')" >> "${stepLog}" ;;
  commit) git commit -q --allow-empty -m moved ;;
  checkout) c=$(git commit-tree 'HEAD^{tree}' -p HEAD -m other) && git checkout -q --detach "$c" ;;
esac
if [ "$step" = gate ]; then
  printf 'unit tier: 1.0 s (budget 15 s), exit 0\\nintegration tier: 2.0 s (budget 130 s)\\ntotal: 3.0 s (limit 150 s)\\n'
else
  printf 'lint times: tsc 1.0s; total 4.0s (budget 90 s)\\n'
fi
`;
}

async function git(repo: Repo, args: readonly string[], cwd = repo.dir) {
  const res = await exec({
    cmd: "git",
    args: [...args],
    purpose: "test: release fixture git",
    timeoutMs: GIT_MS,
    cwd,
    env: repo.env,
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout;
}

async function fixtureRepo(): Promise<Repo> {
  const root = lastingTempDir("devd-release-fixture-", () => {
    shared = undefined;
  });
  const dir = join(root, "repo");
  const origin = join(root, "origin.git");
  const stubs = join(root, "stubs");
  const ghLog = join(root, "gh.log");
  const stepLog = join(root, "steps.log");
  for (const entry of [
    "package.json",
    "bun.lock",
    "tsconfig.json",
    ".gitignore",
    "src",
    "roles",
    "scripts",
  ]) {
    cpSync(join(REPO_ROOT, entry), join(dir, entry), { recursive: true });
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  mkdirSync(stubs);
  writeFileSync(
    join(stubs, "gh"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${ghLog}"\necho "gh pushed=$(git --git-dir="${origin}" tag --list)" >> "${stepLog}"\nexit 0\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(stubs, "bun"), fakeBun(stepLog), { mode: 0o755 });
  // The stub build: logs how many tags exist then, FAKE_BUILD=commit moves HEAD.
  writeFileSync(
    join(stubs, "stub-build"),
    `#!/bin/sh
if [ -n "\${BUILD_VIA_BUN:-}" ]; then verb=build; exec bun $verb --target="$2" --outfile "$1"; fi
echo "build tags=$(git tag --list | wc -l | tr -d ' ')" >> "${stepLog}"
[ "\${FAKE_BUILD:-pass}" = commit ] && git commit -q --allow-empty -m moved
printf '%s %s\\n' "${STUB_BINARY}" "$2" > "$1"
`,
    { mode: 0o755 },
  );
  const home = join(root, "home");
  const base = {
    ...GIT_ENV,
    PATH: withPath(stubs),
  };
  const repo = { dir, origin, ghLog, stepLog, home, stubs, base, env: childEnv(home, base) };
  await git(repo, ["init", "-q", "--bare", origin], root);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["remote", "add", "origin", origin]);
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "fixture"]);
  await git(repo, ["push", "-q", "origin", "main"]);
  return repo;
}

let shared: Promise<Repo> | undefined;

/** The fixture repo, built once for the file and put back to its first state for each test. */
async function freshRepo(): Promise<Repo> {
  shared ??= fixtureRepo();
  const repo = await shared;
  await git(repo, ["checkout", "-q", "-f", "main"]);
  await git(repo, ["reset", "-q", "--hard", "origin/main"]);
  await git(repo, ["clean", "-fdxq", "-e", "node_modules"]);
  for (const tag of (await git(repo, ["tag", "--list"])).split("\n").filter(Boolean)) {
    await git(repo, ["tag", "-d", tag]);
    await git(repo, ["tag", "-d", tag], repo.origin).catch(() => "");
  }
  rmSync(repo.ghLog, { force: true });
  rmSync(repo.stepLog, { force: true });
  return repo;
}

async function release(repo: Repo, version: string, extra: Record<string, string> = {}) {
  const res = await exec({
    cmd: "bash",
    args: ["scripts/release.sh", version],
    purpose: "test: release.sh",
    timeoutMs: RELEASE_MS,
    cwd: repo.dir,
    env: childEnv(repo.home, {
      ...repo.base,
      ...extra,
      DEVD_RELEASE_LOCK_DIR: join(dirname(repo.dir), "release.lock"),
      DEVD_RELEASE_BUILD_CMD: `${join(repo.stubs, "stub-build")} "$1" "$2"`,
    }),
  });
  return { code: res.exitCode, output: `${res.stdout}\n${res.stderr}` };
}

describe("scripts/release.sh", () => {
  test(
    "refuses a dirty tree, with no tag and no release",
    async () => {
      const repo = await freshRepo();
      writeFileSync(join(repo.dir, "scratch.txt"), "uncommitted\n");
      const { code, output } = await release(repo, PKG_VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain("the working tree is dirty");
      expect(await git(repo, ["tag", "--list"])).toBe("");
      expect(existsSync(repo.ghLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "refuses a tree with an untracked source file",
    async () => {
      const repo = await freshRepo();
      writeFileSync(join(repo.dir, "src", "untracked.ts"), "export {};\n");
      const { code, output } = await release(repo, PKG_VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain("the working tree is dirty");
      expect(existsSync(repo.stepLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "refuses a tree with an edited tracked file",
    async () => {
      const repo = await freshRepo();
      writeFileSync(
        join(repo.dir, "package.json"),
        `${readFileSync(join(repo.dir, "package.json"), "utf8")}\n`,
      );
      const { code, output } = await release(repo, PKG_VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain("the working tree is dirty");
      expect(existsSync(repo.stepLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "passes both dirty-tree checks with the gate-begin files lint writes",
    async () => {
      const repo = await freshRepo();
      // The fixture has no lint configuration, so the real lint fails, and it leaves the
      // real gate-begin file behind. The real test gate is too long to run here.
      await exec({
        cmd: "bash",
        args: ["scripts/lint.sh"],
        purpose: "test: run the real lint for its gate-begin file",
        timeoutMs: LINT_MS,
        cwd: repo.dir,
        env: repo.env,
      });
      await exec({
        cmd: process.execPath,
        args: ["scripts/gate-stamp.ts", "begin", "test"],
        purpose: "test: write a real gate-begin file",
        timeoutMs: GIT_MS,
        cwd: repo.dir,
        env: repo.env,
      });
      expect(existsSync(join(repo.dir, ".devd", "gate-begin-lint.json"))).toBe(true);
      const { code, output } = await release(repo, PKG_VERSION, {
        FAKE_LINT: "list",
        FAKE_GATE: "begin",
      });
      expect(output).not.toContain("release.sh:");
      expect(code).toBe(0);
      // The files were there at the early check, and again at the later one.
      const steps = readFileSync(repo.stepLog, "utf8");
      expect(steps).toContain("lint .devd: gate-begin-lint.json");
      expect(steps).toContain("gate .devd: ");
      expect(steps).toContain("gate-begin-test.json");
      expect(existsSync(join(repo.dir, ".devd", "gate-begin-lint.json"))).toBe(true);
    },
    LINT_TEST_BUDGET,
  );

  test(
    "refuses a version that does not match package.json",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, "9.9.9");
      expect(code).not.toBe(0);
      expect(output).toContain(`version 9.9.9 does not match package.json version ${PKG_VERSION}`);
      expect(await git(repo, ["tag", "--list"])).toBe("");
      expect(existsSync(repo.ghLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "builds both binaries and checksums.txt, pushes the tag, and creates the release",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, PKG_VERSION);
      expect(output).not.toContain("release.sh:");
      expect(code).toBe(0);

      const tag = `v${PKG_VERSION}`;
      const out = join(repo.dir, "dist", tag);
      const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
      expect((await git(repo, ["rev-parse", `${tag}^{commit}`], repo.origin)).trim()).toBe(head);

      const lines: string[] = [];
      for (const asset of ["devd-darwin-arm64", "devd-linux-x64"]) {
        expect(existsSync(join(out, asset))).toBe(true);
        const bytes = readFileSync(join(out, asset));
        expect(bytes.toString("utf8")).toBe(`${STUB_BINARY} bun-${asset.slice(5)}\n`);
        lines.push(`${createHash("sha256").update(bytes).digest("hex")}  ${asset}\n`);
      }
      const got = readFileSync(join(out, "checksums.txt"), "utf8").split(/(?<=\n)/);
      expect(got.sort()).toEqual(lines.sort());

      const calls = readFileSync(repo.ghLog, "utf8").trim().split("\n");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBe(
        `release create ${tag} ${join(out, "devd-linux-x64")} ${join(out, "devd-darwin-arm64")} ${join(out, "checksums.txt")} --verify-tag --title devd ${PKG_VERSION} --notes devd ${PKG_VERSION}`,
      );
    },
    BUDGET,
  );

  test(
    "stops before the tag when only the darwin-arm64 build fails",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, PKG_VERSION, {
        BUILD_VIA_BUN: "1",
        FAKE_BUN_FAIL_TARGET: "bun-darwin-arm64",
      });
      expect(output).toContain("build broke for bun-darwin-arm64");
      expect(code).toBe(9);
      expect(
        readFileSync(join(repo.dir, "dist", `v${PKG_VERSION}`, "devd-linux-x64"), "utf8"),
      ).toContain("bun-linux-x64");
      expect(await git(repo, ["tag", "--list"], repo.origin)).toBe("");
      expect(existsSync(repo.ghLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "install.sh installs the darwin-arm64 binary release.sh made on an Apple Silicon Mac",
    async () => {
      const repo = await freshRepo();
      expect((await release(repo, PKG_VERSION)).code).toBe(0);
      const tag = `v${PKG_VERSION}`;
      const out = join(repo.dir, "dist", tag);
      expect(existsSync(join(out, "devd-darwin-arm64"))).toBe(true);
      const base = join(repo.home, "releases");
      mkdirSync(join(base, tag), { recursive: true });
      for (const f of ["devd-darwin-arm64", "checksums.txt"]) {
        cpSync(join(out, f), join(base, tag, f));
      }
      const bin = join(repo.home, "uname-stubs");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo arm64 ;; *) echo fixture ;; esac\n',
        { mode: 0o755 },
      );
      const dest = join(repo.home, ".devd", "bin", PKG_VERSION, "devd");
      expect(existsSync(dest)).toBe(false);
      const res = await exec({
        cmd: "bash",
        args: [join(repo.dir, "scripts", "install.sh"), PKG_VERSION],
        purpose: "test: install.sh on a stub Apple Silicon Mac",
        timeoutMs: GIT_MS,
        cwd: repo.dir,
        env: childEnv(repo.home, {
          ...repo.base,
          PATH: withPath(bin, repo.stubs),
          DEVD_RELEASE_BASE_URL: `file://${base}`,
          DEVD_SKIP_PLUGIN: "1",
          DEVD_SKIP_TOOLS: "1",
          DEVD_SKIP_SYSTEM_LINK: "1",
        }),
      });
      expect(res.stderr).not.toContain("install.sh:");
      expect(res.exitCode).toBe(0);
      expect(readFileSync(dest)).toEqual(readFileSync(join(out, "devd-darwin-arm64")));
    },
    BUDGET + GIT_MS,
  );

  test(
    "refuses a version whose tag already exists",
    async () => {
      const repo = await freshRepo();
      await git(repo, ["tag", `v${PKG_VERSION}`]);
      const { code, output } = await release(repo, PKG_VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain(`tag v${PKG_VERSION} already exists`);
    },
    BUDGET,
  );

  test(
    "stops on a failing lint with its output and exit code, before any build or tag",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, PKG_VERSION, { FAKE_LINT: "fail" });
      expect(code).toBe(7);
      expect(output).toContain("lint broke");
      expect(output).toContain("lint failed (exit 7)");
      expect(readFileSync(repo.stepLog, "utf8")).toBe("lint\n");
      expect(await git(repo, ["tag", "--list"])).toBe("");
      expect(existsSync(join(repo.dir, "dist"))).toBe(false);
      expect(existsSync(repo.ghLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "stops on a failing test gate with its output and exit code, before any build or tag",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, PKG_VERSION, { FAKE_GATE: "fail" });
      expect(code).toBe(7);
      expect(output).toContain("gate broke");
      expect(output).toContain("test:gate failed (exit 7)");
      expect(readFileSync(repo.stepLog, "utf8")).toBe("lint\ngate\n");
      expect(await git(repo, ["tag", "--list"])).toBe("");
      expect(existsSync(join(repo.dir, "dist"))).toBe(false);
      expect(existsSync(repo.ghLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "stops on test gate exit 3 and says the gate was inconclusive",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, PKG_VERSION, { FAKE_GATE: "exit3" });
      expect(code).toBe(3);
      expect(output).toContain("gate host busy");
      expect(output).toContain("the gate was inconclusive (busy host or busy lock)");
      expect(output).toContain("the release did not pass");
      expect(await git(repo, ["tag", "--list"])).toBe("");
      expect(existsSync(join(repo.dir, "dist"))).toBe(false);
      expect(existsSync(repo.ghLog)).toBe(false);
    },
    BUDGET,
  );

  test(
    "refuses a HEAD that is not origin/main, with nothing built or tagged",
    async () => {
      const repo = await freshRepo();
      await git(repo, ["commit", "-q", "--allow-empty", "-m", "local only"]);
      const { code, output } = await release(repo, PKG_VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain("HEAD is not origin/main");
      expect(existsSync(repo.stepLog)).toBe(false);
      expect(await git(repo, ["tag", "--list"])).toBe("");
      expect(existsSync(join(repo.dir, "dist"))).toBe(false);
    },
    BUDGET,
  );

  test(
    "runs the checks, lint, gate, build, tag and push in order, and prints the times",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, PKG_VERSION);
      expect(output).not.toContain("release.sh:");
      expect(code).toBe(0);
      expect(readFileSync(repo.stepLog, "utf8")).toBe(
        `lint\ngate\nbuild tags=0\nbuild tags=0\ngh pushed=v${PKG_VERSION}\n`,
      );
      expect(output).toContain("unit tier: 1.0 s");
      expect(output).toContain("integration tier: 2.0 s");
      expect(output).toContain("total: 3.0 s");
      expect(output).toContain("lint times: tsc 1.0s; total 4.0s");
    },
    BUDGET,
  );

  const checks: ReadonlyArray<readonly [string, string]> = [
    ["lint", "FAKE_LINT"],
    ["gate", "FAKE_GATE"],
  ];
  for (const [step, key] of checks) {
    for (const mode of ["commit", "checkout"]) {
      test(
        `refuses when the ${step} moves HEAD (${mode}), with nothing built or tagged`,
        async () => {
          const repo = await freshRepo();
          const { code, output } = await release(repo, PKG_VERSION, { [key]: mode });
          expect(code).not.toBe(0);
          expect(output).toContain("HEAD moved during the checks");
          expect(readFileSync(repo.stepLog, "utf8")).not.toContain("build");
          expect(await git(repo, ["tag", "--list"])).toBe("");
          expect(existsSync(join(repo.dir, "dist"))).toBe(false);
          expect(existsSync(repo.ghLog)).toBe(false);
        },
        BUDGET,
      );
    }
  }

  test(
    "refuses to tag when HEAD moves during the build",
    async () => {
      const repo = await freshRepo();
      const { code, output } = await release(repo, PKG_VERSION, { FAKE_BUILD: "commit" });
      expect(code).not.toBe(0);
      expect(output).toContain("HEAD moved during the checks");
      expect(await git(repo, ["tag", "--list"])).toBe("");
      expect(existsSync(repo.ghLog)).toBe(false);
    },
    BUDGET,
  );
});
```