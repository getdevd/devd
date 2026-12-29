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
    "card": "MOX-1979",
    "title": "Prevent repeated manager alerts and bound busy-pane delivery",
    "description": "## Problem and desired outcome\n\nThe engineering manager receives a backlog of escalation and operational alerts, while a busy manager pane can keep the poll occupied until its service times out. Surface each still-actionable condition with bounded delivery work, while preserving distinct requests and ensuring real asks are not lost.\n\n## Scope\n\nInvestigate and fix repeated or stale alert production and busy-manager delivery in the existing message/poll paths. Identify stable source/request/notice identity before deduplicating: do not collapse distinct requests, suppress new episodes, discard an unanswered ask, weaken message atomicity, or infer that acknowledged means answered. Avoid a new alert framework. The busy-pane retries and timeout are observed together; their causal connection is a hypothesis to test, not an established root cause.\n\n## Verification\n\n* Use deterministic disposable-store controls for repeated same-source same-request same-notice versus distinct source/request/notice and new episodes; assert only redundant pending alerts are suppressed and actionable asks remain durable.\n* Exercise a busy manager through the actual poll and delivery path with a fake pane runner: bound notification attempts per destination per pass, preserve durable undelivered messages, then make the manager available and prove delivery. Include failure and concurrency controls for existing atomicity and no lost asks.\n* Preserve the current escalation/answer semantics and show legitimate distinct asks continue to reach the manager. Run focused tests, normal independent review and full gate; no model calls in tests.\n\n## Evidence and boundaries\n\nRead-only HQ SQLite snapshot on 2026-11-04: 4,497 messages addressed to an EM-like address over retained history; 1,584 asks and 2,913 messages. Exact text grouping shows 1,575 distinct ask texts (9 repeated occurrences) and 2,637 distinct message texts (276 repeated occurrences); identical text is not proof of the same request. From poll, 678 messages included 515 matching an escalation keyword; tick produced 286 messages including 232 matching a blocker keyword. Keyword categories are approximate, not unique conditions. There are 4,245 ask.escalated events with 4,245 distinct recorded ask IDs and 4,245 distinct message IDs; do not claim those are duplicate events. In the 09:10:29–09:13:29 HQ poll journal window, 587 no-empty-prompt warnings preceded the 09:13:29 systemd 180-second timeout. No pane contents or credentials are needed.\n\nMOX-1923 is a broad bug list, including duplicate or late poll notices. MOX-1940 owns computed stalled-work/park notices, not this general backlog and busy-manager delivery issue. Preserve those boundaries. No production data copies, model calls, deployment or session operations are authorized by this issue alone.\n\n## Source-specific implementation guidance and discriminating controls\n\nInspected fetched origin/main 061b0a4498456fdaf42f69c7591a4438fb6051ed: `src/cli/poll.ts` serially calls `notifyStored` for each spec-cap reminder and each unanswered-ask reminder before session checks and owner stages; `src/cli/message-delivery.ts` attempts idle push and delivery for each call. `src/core/store.ts` atomically records unanswered-ask reminder and cadence by ask ID, with a 30-minute interval and linked-answer ancestry handling. `src/poll/poll.ts` records each escalation with its event atomically and deduplicates a source ask and next level. Existing checks are useful: do not replace them with global text deduplication or change linked-only reply/30-minute repeat semantics. Whether serial notification is the cause of the observed timeout remains to be reproduced; no causal claim from correlation alone.\n\nPrefer the existing durable messages and existing manager notification mechanism. Investigate whether one bounded notification attempt per destination per pass after storing all due reminders is sufficient; implement only if a focused actual-path control proves it preserves delivery and retry after failure. Do not add a queue, new delivery protocol, or silently acknowledge messages. Preserve each due request, per-ask cadence and atomicity. Distinct requests remain distinct even if text matches. If source behavior requires a different minimal fix, document the evidence and retain all criteria.\n\nAdd a deterministic actual `poll` command integration control with a disposable store and a fake busy pane: seed multiple independently due asks and any applicable spec-cap notices; verify each durable due reminder and original ask exists, no duplicate within its own cadence, and manager notification attempts are bounded independently of backlog size while later poll stages complete. The pre-fix per-ID loop must fail the attempt-count or completion assertion. Make the pane available in a subsequent pass and verify the existing delivery/backstop exposes every durable pending item; repeat with a simulated delivery failure and concurrent poll processes. Assert a linked answer suppresses its own future reminder, another unanswered request remains eligible, a new due interval produces the permitted reminder, and rollback leaves no partial reminder/cadence. Include a negative control that disabling the bound makes the targeted assertion fail. Never rely on a real model or network in tests.\n\nAfter release, run the actual installed poll entry point with a disposable home/store, isolated fake runner and no live sessions, tracker or provider; retain version, command, results and cleanup. This verifies installed orchestration without claiming live production recovery. Independent review and full gate remain required.\n\n## Spec-review correction: count the whole pass\n\nIndependent review found that the same poll pass also calls `checkSessions` and its existing delivery backstop. Count all manager pane/activity/send-keys interactions over the complete command, not only the reminder callback; a bounded constant per poll process is required, not a claim of one total interaction. Keep the 30-minute per-ask cadence: a later due interval may create a new reminder even while the prior reminder remains unread; suppression here means only duplicate emission for the same ask and cadence interval or duplicate spec notice, never suppress a genuinely distinct ask or later allowed reminder.\n\nCandidate for review: collect stored spec-cap IDs, and when unanswered reminders are ready attempt at most one `pushIdle` for an appropriate stored ID across both sets, before potentially slow tracker reads. The ordinary same-pass `checkSessions` backstop remains responsible for recovery; if the reminder callback never runs or throws, ensure already-stored spec notices get a best-effort fallback. This is a candidate, not a requirement to preserve it if tests find it unsound. Check the real inbox exposes all pending messages including one arriving during notification; never mark any unshown message as pushed or acknowledged. Failure must leave them durable for the existing backstop. Count whole-pass interactions under two concurrent processes, busy and idle manager, injected callback failure, and a new message arriving during delivery. Assert later owner/poll stages run despite busy pane, and prevent self-wake loops.\n\nDo not call the entire poll constant-time: reminder/ancestry and spec scans grow with history. Measure history-sensitive work separately and report its limits. Reproduce the cause of timeout with the fake runner before claiming it. Installed disposable acceptance must use isolated HOME/DEVD_HOME and PATH stubs for systemctl, tmux, systemd-run and claude; assert no process launch occurs and no real tracker/provider is contacted. Retain original failing review as evidence.\n\n## Continuation: paused delivery and expected deferrals (owner orders 27178, 27179)\n\nThe first merge is kept as is. Its acceptance stays in force. This continuation adds one minimal repair in the existing tick path. No new framework, queue, scheduler or timeout increase. Do not raise the error limit and do not unpause automatically.\n\nWhere the code is: `src/cli/tick.ts` (`pausedPass`, `deliverPending`), `src/tick/pause.ts` (stored pause, error count), and the typed `TickCallError` and tick events.\n\n## Acceptance criteria\n\n1. \\[unit\\] A tick pass that finds a stored fault pause (`tick.paused` with no later `tick.resumed`) still runs `deliverPending` and delivers a pending manager message. Mechanical work (spawn, resume, move) stays skipped while paused. Failing case: the paused pass returns before `deliverPending`.\n2. \\[unit\\] An expected deferral (pass deadline reached, no budget left) is recorded as a deferral and does not count toward the fault-pause error limit. Many deferred cards over repeated passes never record `tick.paused`. Mixed passes with deferrals and genuine failures count only the genuine failures. Failing case: 101 budget deferrals trip the pause.\n3. \\[unit\\] A genuine failure still counts toward the limit, and the limit still records `tick.paused` and a manager notice. Failing case: a real error is classified as a deferral and the pause never trips.\n4. \\[unit\\] The manager pause notice from criterion 3 is delivered by the next paused pass (criterion 1). Failing case: the notice stays unread while paused.\n5. \\[unit\\] The error limit value is unchanged and no code unpauses automatically. A test runs `devd config set tick.paused false` against a disposable store and shows a `tick.resumed` event. Failing case: the limit changes, or a pass records `tick.resumed` itself, or the command records no event.\n6. \\[unit\\] The acceptance of the first merge (bounded notification per destination, durable asks, per-ask cadence) still passes with no edited assertion. Failing case: an existing MOX-1979 test changes to pass.\n7. \\[post-deploy\\] host: hq. output: \\~/.devd/coordination/MOX-1979-installed.txt. After release, the installed poll entry point (which runs the tick pass; the test names the tick call it makes) runs with an isolated HOME and DEVD_HOME, PATH stubs for systemctl, tmux, systemd-run and claude, and no live session, tracker or provider. The run shows the first merge's bounded notification and a paused pass that delivers a pending message. Version, command, result and cleanup are kept in a card comment. Failing case: a process launches or a real tracker is contacted.\n8. \\[unit\\] covers: 9. Tests use a disposable store and fake runner. No model or network call.\n9. \\[pre-merge\\] Lint and the full gate pass on the branch. Failing case: either fails.\n\n## Out of scope here\n\nThe poll starvation repair (slow sweep or cleanup stages consuming the whole 150 s budget, lingering child processes, exit before the 180 s service timeout) is a separate backlog card. Its evidence stays in the comments of this card. It depends on this card landing first.\n\n## Evidence added since the first merge\n\nSee the comments of 2026-11-05 on this card and followups 776 and 778. Followup 776 (a tell not delivered to an idle input box that holds an unsent draft) stays a separate record and is not in this continuation.\n\nComment: Handoff: 4645b3adb9bb is merged. The Engineer session is stopped and its slot is free. Landed commit: 4645b3adb9bb04a7b90b08be4e01070c64aac064. Pending: the post-merge check has not passed. Clears when: a post-merge check of the landed commit passes; the existing finish rule then posts the closeout and moves the card to Done. The card stays unfinished until then.\n\nComment: Installed 0.8.79 criterion 7 now PASS: actual installed 'devd poll' in isolated HOME with stateful stubs. Busy pane: stub calls 7 for both 1 and 8 asks, no typing. Paused pass: pointer typed AND Enter submitted once for both 1 and 8 asks; asks stay unacked, no tick.resumed, no Engineer resumed. No launch, no tracker. Evidence ~/.devd/coordination/MOX-1979-installed.txt. Cleanup: scratch dirs only.\n\nComment: Installed 0.8.79 criterion 7 check done on HQ in an isolated HOME with stubs. Paused tick pass typed the pending-message pointer into the idle pane; no process launched, no tracker contacted. Evidence: ~/.devd/coordination/MOX-1979-installed.txt. Cleanup: isolated scratch dir only.\n\nComment: Post-deploy criterion 7 (installed run on hq) runs after the next release; the pmv environment is not configured. No waiver. Tracked for the release check.\n\nComment: What: A paused tick pass now types pending pointers for the manager (delivery only, nothing is resumed), and expected deferrals (pass budget or quota ran out) are stored as tick.deferral events that do not count toward the error limit. Why: the pause notice stayed unread while paused, and many budget deferrals could trip the fault pause. How: TickCallError carries a deferral flag set at the budget and quota sources; the error record takes the caught value and stores a deferral for flagged ones; spawn keeps the typed error; session recovery has a delivery-only mode used by the paused pass. The error limit is unchanged and only devd config set tick.paused false resumes. Tests cover paused delivery, 101 real card refusals over repeated passes, a mixed pass, and the config resume. Decided alone: none. Next: post-deploy installed check (criterion 7) after release; unit-tier is ~1.8 s over its 15 s target because of the 101-refusal control.\n\nComment: Evidence 2026-11-05 (owner order 27178): tick.paused event 116288 fired again after 101 ordinary pass-budget errors. The pause notice 27177 cannot pass deliverPending while paused. Fix wanted: paused work still delivers messages; expected budget deferrals must not trip the fault circuit. Next free slot goes to this card.\n\nComment: New causal recurrence after supported resume: pass recorded many tick.error rows for ordinary budget exhaustion, including parked Acmeco historical cards (latest116243-248) plus116253. These expected deferrals feed 50-error circuit breaker, so a large deferred pass can pause delivery again. Distinguish expected deadline/no-budget deferral from genuine failures using existing typed TickCallError/events; preserve genuine fault pause, durable work and bounded notification. Regression: many deferred cards across repeated passes must not trip fault pause; a real failure still does; pending manager notice remains deliverable while fault-paused. Keep one minimal existing-path repair; avoid automatic blanket unpause/error-limit raise.\n\nComment: Confirmed primary current delivery stop: latest pause/resume event is tick.paused115762 (101 budget errors, limit50), no later tick.resumed; config.tick.paused is false. src/cli/tick.ts writes tick.beat then pausedPass returns before deliverPending; src/tick/pause.ts persists pause until resumed. Thus later successful poll/heartbeat does not establish active delivery. Circuit breaker also prevents its manager pause notice/new asks being delivered through tick itself. Supported recovery requested TL: devd config set tick.paused false (records resume). Repair should preserve safety pause for mechanical work while retaining bounded pending-message delivery/manager recovery notice, using existing path and deterministic paused-pass control. Do not simply raise error limit or auto-unpause all faults.\n\nComment: Source follow-up to live07:01timeout: src/cli/poll.ts currentlines737-738 runs sweep before tick; budgeted gives each stage calls.remainingMs(), so earlier operations can consume whole150s. Tick owns delivery after owner replies (comment near437). Regression must exercise repeated complete poll calls with slow fake cleanup/history and pending manager message, prove an actual bounded delivery attempt occurs, preserve durable asks and cancel cleanup subprocesses so command exits before service180s. Prefer minimal ordering/budget fix to existing stages, no new scheduler, queue, model, timeout increase or global history deletion. Current pass only proves deferral plus lingering process; exact lingering-child cause remains unproven.\n\nComment: Runtime failure Nov5 07:00-07:01 UTC: normal devd-poll.service sweep cancelled after 42s, then tick/login/prune/gate deferred because command budget ended; printed 0 told, but process persisted until systemd timeout SIGTERM at07:01:13 (ExecMainStatus15). EM idle since04:48; real TL handoff27129 remains unacked amid repeated historical655-ask alerts. Preserve logs; this is not autonomous delivery success. Need bounded poll stages to leave time for actual pending-message delivery. No timeout increase or manual wake counted as acceptance.\n\nComment: More precise current pass evidence supersedes inference that cap recovery never ran: events114965/114966 at03:10:18 show tick itself raised2031cap to9 and recorded raise-cap. No resume act followed;114978 at03:10:56 tick.deferred lists99 cards including2031, after passbudget errors114967-977. EM later explicitly resumed. Thus this case is partial raise/resume recovery, not missing cap ownership or proof no tick actions. Retain receipt and test next-pass resume continuation/no second raise before changing policy. Original ask still needed linked answer separately.\n\nComment: Causal readback Nov5 03:09: replay26948 is a new ask text escalated from original26898, not duplicate insertion. Original26898 had ACK but no linked answer while cap was actually raised/resumed; manager coordination26900 was an unlinked message. After answering26948, TL finally wrote26952 reply_to26898. Likewise26953 escalates original26905, which is ACKed but has no reply_to answer yet. Preserve existing per-ask cadence/answer ancestry. Correct normal resolution must link the actual answer to the original; do not suppress genuinely unanswered asks or global text-dedupe. Existing tests should distinguish ACK, unlinked resolution/resume, and linked answer.\n\nComment: Live delivery case 2026-11-05 02:55 UTC: public tell em --pane reports no live session, while cached EM running, actual Claude PID953203 and per-session tmux socket devd-541d1202-651e-46a2-aa54-d3b297b57811 exist. Targeting exact UUID instead recognizes session and reports busy/queued. Preserve queued originals26930/31/33 and bounded delivery; inspect alias resolution before assuming process dead or restarting. No new polling loop/framework.\n\nComment: Next actual scheduled .75 pass02:43:06-02:45:36: tick deferred with no answer within60s;cancelled, later stages deferred at overallbudget, store.newestEventOfKind rejected after stage cancellation. Journal also names historic gone eng:MOX-1880 automatic resume limit3, no-free-slot messages correctly name actual2017/2031. Latesttick.run remains114713 frompreviouspass, so this pass did not record completedtick.run. Do not infer absentrecordmeansnoactions: journal shows tick activities before cancellation. Retain this distinction in diagnosis and repeated-pass acceptance.\n\nComment: Installed .75 loop observation Nov5: systemd devd-poll pass02:36:13-02:38:47 exits1 at bounded pass end, not systemd kill. Actual tick.error114703/114706/114709/114712/114715/114716 report budget ended while escalating old MOX-2003(alreadyDone),2027,1988,2026 and record stage. Prior pass114567 stops at1961tracker read with <10s left. Meanwhile new2029ask26905 remains unread at02:39. Source poll.ts runs checkSessions before tick; cli/tick.ts passProjects runs orphans/cleanDone/nudge before sortedprojects. This is evidence of incomplete passes, not proof which stage caused starvation. Preserve current deadlines and all durable asks; investigate time by existing stage/row and repeated-pass progress before adding any fix. No new alert framework or blankettimeout increase.\n\nComment: Merged with lint and full gate passed. The automatic Done transition is corrected to In Review: release, installation and verification through the real installed entry point are still outstanding. Prior failures and review history remain preserved.\n\nComment: User-approved T3 lesson: coalesce bounded notification work while preserving each durable pending request and retry; this issue remains the implementation owner."
  },
  "criteria": [
    {
      "id": "C1",
      "text": "\\[unit\\] A tick pass that finds a stored fault pause (`tick.paused` with no later `tick.resumed`) still runs `deliverPending` and delivers a pending manager message. Mechanical work (spawn, resume, move) stays skipped while paused. Failing case: the paused pass returns before `deliverPending`."
    },
    {
      "id": "C2",
      "text": "\\[unit\\] An expected deferral (pass deadline reached, no budget left) is recorded as a deferral and does not count toward the fault-pause error limit. Many deferred cards over repeated passes never record `tick.paused`. Mixed passes with deferrals and genuine failures count only the genuine failures. Failing case: 101 budget deferrals trip the pause."
    },
    {
      "id": "C3",
      "text": "\\[unit\\] A genuine failure still counts toward the limit, and the limit still records `tick.paused` and a manager notice. Failing case: a real error is classified as a deferral and the pause never trips."
    },
    {
      "id": "C4",
      "text": "\\[unit\\] The manager pause notice from criterion 3 is delivered by the next paused pass (criterion 1). Failing case: the notice stays unread while paused."
    },
    {
      "id": "C5",
      "text": "\\[unit\\] The error limit value is unchanged and no code unpauses automatically. A test runs `devd config set tick.paused false` against a disposable store and shows a `tick.resumed` event. Failing case: the limit changes, or a pass records `tick.resumed` itself, or the command records no event."
    },
    {
      "id": "C6",
      "text": "\\[unit\\] The acceptance of the first merge (bounded notification per destination, durable asks, per-ask cadence) still passes with no edited assertion. Failing case: an existing MOX-1979 test changes to pass."
    },
    {
      "id": "C7",
      "text": "\\[post-deploy\\] host: hq. output: \\~/.devd/coordination/MOX-1979-installed.txt. After release, the installed poll entry point (which runs the tick pass; the test names the tick call it makes) runs with an isolated HOME and DEVD_HOME, PATH stubs for systemctl, tmux, systemd-run and claude, and no live session, tracker or provider. The run shows the first merge's bounded notification and a paused pass that delivers a pending message. Version, command, result and cleanup are kept in a card comment. Failing case: a process launches or a real tracker is contacted."
    },
    {
      "id": "C8",
      "text": "\\[unit\\] covers: 9. Tests use a disposable store and fake runner. No model or network call."
    },
    {
      "id": "C9",
      "text": "\\[pre-merge\\] Lint and the full gate pass on the branch. Failing case: either fails.\n"
    }
  ],
  "decided": [],
  "prior_findings": []
}
```

## Diff (base 5b287582d6de1e76648887e867b41e77d5309041 to HEAD)

```
diff --git a/.devd/check.json b/.devd/check.json
index c95d4d49..f7e32690 100644
--- a/.devd/check.json
+++ b/.devd/check.json
@@ -1,18 +1,19 @@
 {
-  "targeted_tests": ["test/unit/cli/pmv-project-flag.test.ts", "test/unit/cli/pmv.test.ts"],
+  "targeted_tests": ["test/unit/tick/paused-delivery.test.ts"],
   "fix_check": {
     "command": [
       "bun",
       "test",
       "--reporter=junit",
       "--reporter-outfile=.devd/junit.xml",
-      "test/unit/cli/pmv-project-flag.test.ts"
+      "test/unit/tick/paused-delivery.test.ts"
     ],
-    "test_files": ["test/unit/cli/pmv-project-flag.test.ts"],
+    "test_files": ["test/unit/tick/paused-delivery.test.ts"],
     "test_ids": [
-      "test/unit/cli/pmv-project-flag.test.ts > devd pmv --project > a card with no session rows reads the card from the named project and runs",
-      "test/unit/cli/pmv-project-flag.test.ts > devd pmv --project > a card with sessions in two projects: the flag picks one, no flag lists both",
-      "test/unit/cli/pmv-project-flag.test.ts > devd pmv --project > the usage text shows the flag and an unknown project is refused by name"
+      "test/unit/tick/paused-delivery.test.ts > a paused tick pass > delivers a pending manager message and does no card work",
+      "test/unit/tick/paused-delivery.test.ts > a paused tick pass > the pause notice from the error limit is delivered by the next paused pass",
+      "test/unit/tick/paused-delivery.test.ts > expected deferrals > 101 budget deferrals over passes never pause the tick",
+      "test/unit/tick/paused-delivery.test.ts > expected deferrals > a mixed pass counts only the genuine failures"
     ]
   }
 }
diff --git a/src/cli/tick.ts b/src/cli/tick.ts
index 1caae3ff..86562faf 100644
--- a/src/cli/tick.ts
+++ b/src/cli/tick.ts
@@ -205,7 +205,11 @@ export async function tickPass(
     }
     runRetention(ctx, devdHome(deps.env));
     try {
-      if (pausedPass(ctx.store, config, life.clock.now())) return { kind: "ran", failed: false };
+      if (pausedPass(ctx.store, config, life.clock.now())) {
+        // Mechanical work stays skipped; a pending manager message (the pause notice) is not work.
+        await deliverPending(ctx, calls, deps);
+        return { kind: "ran", failed: ctx.failed };
+      }
     } catch (e) {
       recordError(ctx, "", null, "record", e instanceof Error ? e.message : String(e));
       return { kind: "ran", failed: true };
diff --git a/src/tick/pass.ts b/src/tick/pass.ts
index f26dd802..fdd4518f 100644
--- a/src/tick/pass.ts
+++ b/src/tick/pass.ts
@@ -104,7 +104,21 @@ export const newTally = (): Tally => ({
 
 export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
 
-/** Records a `tick.error`. A store that cannot take it still marks the run as failed. */
+/** The words of an expected deferral: the pass ran out of budget or quota and the work waits. */
+const DEFERRAL_MARKERS: readonly string[] = [
+  "the pass budget has ended",
+  "the pass budget ended",
+  "the rest waits for the next pass",
+  "the pass already started",
+  "less than 10 s of the pass budget is left",
+];
+
+/** True when `error` says the work was put off for the next pass, not that it failed. */
+const isDeferral = (error: string): boolean => DEFERRAL_MARKERS.some((m) => error.includes(m));
+
+/**
+ * Records a `tick.error`. An expected deferral is a `tick.deferral` event instead: it does
+ * not fail the run and does not count toward the error limit. A store that cannot take it still marks the run as failed. */
 export function recordError(
   ctx: Pick<TickCtx, "failed" | "tally" | "store">,
   project: string,
@@ -113,6 +127,14 @@ export function recordError(
   error: string,
   extra: Readonly<Record<string, string>> = {},
 ): void {
+  if (isDeferral(error)) {
+    try {
+      ctx.store.appendEvent("tick.deferral", { project, card, stage, error, ...extra });
+    } catch {
+      // A deferral that cannot be written is only a missing note.
+    }
+    return;
+  }
   ctx.failed = true;
   ctx.tally.errors++;
   try {
diff --git a/test/unit/tick/pass-budget.test.ts b/test/unit/tick/pass-budget.test.ts
index 010e2b0e..4caeeb46 100644
--- a/test/unit/tick/pass-budget.test.ts
+++ b/test/unit/tick/pass-budget.test.ts
@@ -201,7 +201,9 @@ describe("tick pass with a hung call", () => {
     expect(w.clock.now() - start).toBe(w.PASS_MS);
     expect(w.scanned).toEqual(["p1", "p2", "p3", "p4", "p5"]);
     expect(await w.tryLock()).toBe(true);
-    expect(w.errors().some((e) => e.includes("the pass budget ended"))).toBe(true);
+    // The end of the budget is an expected deferral, not a fault that counts toward the pause.
+    const deferred = w.store.eventsOfKind("tick.deferral").map((e) => String(e.data.error));
+    expect(deferred.some((e) => e.includes("the pass budget ended"))).toBe(true);
   });
 
   test("every call the pass context offers reaches its function inside a deadline", async () => {
diff --git a/test/unit/tick/paused-delivery.test.ts b/test/unit/tick/paused-delivery.test.ts
new file mode 100644
index 00000000..b91b2826
--- /dev/null
+++ b/test/unit/tick/paused-delivery.test.ts
@@ -0,0 +1,191 @@
+/** A paused tick still delivers the manager's pending messages; expected deferrals are not faults. */
+import { describe, expect, test } from "bun:test";
+import { join } from "node:path";
+import type { CliDeps } from "../../../src/cli/deps.ts";
+import { main } from "../../../src/cli/router.ts";
+import { tickPass } from "../../../src/cli/tick.ts";
+import { FakeClock } from "../../../src/core/clock.ts";
+import type { Config } from "../../../src/core/config.ts";
+import { ok } from "../../../src/core/result.ts";
+import { Store } from "../../../src/core/store.ts";
+import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
+import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
+import { newTally, recordError } from "../../../src/tick/pass.ts";
+import { DEFAULT_ERROR_LIMIT } from "../../../src/tick/pause.ts";
+import type { CommandResult } from "../../../src/tick/types.ts";
+import { gitRunner } from "../../../src/vcs/git.ts";
+import { StubRunner } from "../../helpers/stub-runner.ts";
+import { tempDir } from "../../helpers/tmp.ts";
+
+const NOW = 1_700_000_000_000;
+const EMPTY: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
+const EM_SID = "00000000-0000-4000-8000-0000000000e1";
+
+class Pane extends StubRunner {
+  override async activity() {
+    return ok({ quiet_s: 60, tool_running: false });
+  }
+}
+
+function world() {
+  const dir = tempDir();
+  const clock = new FakeClock(NOW);
+  const opened = Store.open(join(dir, "devd.db"), clock);
+  if (!opened.ok) throw new Error(opened.error.kind);
+  const store = opened.value;
+  const config: Config = { projects: { p: { repo: "/r/p" } } };
+  const typed: string[] = [];
+  let scans = 0;
+  const life: LifecycleDeps = {
+    store,
+    clock,
+    runner: new Pane(),
+    lockDir: join(dir, "locks"),
+    rolesDir: join(dir, "roles"),
+    waitsDir: join(dir, "waits"),
+    typeInto: async (_row, text) => {
+      typed.push(text);
+      return null;
+    },
+  };
+  store.insertSession({
+    session_id: EM_SID,
+    name: "em",
+    role: "em",
+    card_id: null,
+    project: null,
+    machine: "hq",
+    runtime: "claude",
+    handle: "h",
+    cwd: "/w",
+    status: "running",
+    started_at: NOW - 1000,
+  });
+  store.setIdleSince(EM_SID, NOW - 500);
+  const never = (what: string) => () => {
+    throw new Error(`never reaches ${what}`);
+  };
+  const deps: CliDeps = {
+    clock,
+    env: { HOME: dir, DEVD_TEST_KEY: "k" },
+    cwd: dir,
+    out: () => {},
+    err: () => {},
+    which: () => null,
+    tracker: never("a tracker"),
+    reviewer: never("a reviewer"),
+    verifyResults: storedVerifyResults,
+    runner: never("a session"),
+    git: gitRunner,
+    codeHost: never("a code host"),
+    readStdin: async () => "",
+    tick: {
+      seams: {
+        scan: async () => {
+          scans++;
+          return EMPTY;
+        },
+        raiseCap: async () => EMPTY,
+        spawn: async () => EMPTY,
+        worker: {
+          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
+          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
+        },
+        tell: async () => EMPTY,
+      },
+    },
+  };
+  const errors = (n: number, error = "boom") => {
+    for (let i = 0; i < n; i++)
+      store.appendEvent("tick.error", { project: "p", card: `P-${i}`, stage: "row", error });
+  };
+  const pass = () => tickPass(deps, config, life, main);
+  return {
+    store,
+    errors,
+    pass,
+    typed,
+    scans: () => scans,
+    of: (k: string) => store.eventsOfKind(k),
+  };
+}
+
+describe("a paused tick pass", () => {
+  test("delivers a pending manager message and does no card work", async () => {
+    const w = world();
+    w.store.appendEvent("tick.paused", { count: 51, limit: 50, error: "x", card: "" });
+    w.store.addMessage({ type: "message", from: "tl:p", to: "em", text: "hello" });
+    await w.pass();
+    expect(w.scans()).toBe(0);
+    expect(w.typed.length).toBe(1);
+    expect(w.typed[0]).toContain(String(w.store.pendingMessages(["em"])[0]?.id));
+  });
+
+  test("the pause notice from the error limit is delivered by the next paused pass", async () => {
+    const w = world();
+    w.errors(DEFAULT_ERROR_LIMIT + 1);
+    await w.pass();
+    expect(w.of("tick.paused")).toHaveLength(1);
+    expect(w.store.pendingMessages(["em"])).toHaveLength(1);
+    await w.pass();
+    expect(w.scans()).toBe(0);
+    expect(w.typed.length).toBe(1);
+    expect(w.of("tick.resumed")).toHaveLength(0);
+  });
+});
+
+describe("expected deferrals", () => {
+  const ctxOf = (w: ReturnType<typeof world>) => ({
+    failed: false,
+    tally: newTally(),
+    store: w.store,
+  });
+
+  test("101 budget deferrals over passes never pause the tick", async () => {
+    const w = world();
+    const ctx = ctxOf(w);
+    for (let i = 0; i < 101; i++)
+      recordError(ctx, "p", `P-${i}`, "card", "tell: the pass budget has ended");
+    recordError(ctx, "", null, "row", "the pass budget ended; the rest waits for the next pass");
+    expect(ctx.failed).toBe(false);
+    expect(w.of("tick.error")).toHaveLength(0);
+    expect(w.of("tick.deferral")).toHaveLength(102);
+    await w.pass();
+    expect(w.of("tick.paused")).toHaveLength(0);
+    expect(w.scans()).toBe(1);
+  });
+
+  test("a mixed pass counts only the genuine failures", async () => {
+    const w = world();
+    const ctx = ctxOf(w);
+    for (let i = 0; i < 200; i++)
+      recordError(ctx, "p", null, "card", "x: the pass budget has ended");
+    w.errors(DEFAULT_ERROR_LIMIT);
+    await w.pass();
+    expect(w.of("tick.paused")).toHaveLength(0);
+  });
+
+  test("a genuine failure still counts, and one past the limit pauses and tells the EM", async () => {
+    const w = world();
+    const ctx = ctxOf(w);
+    for (let i = 0; i <= DEFAULT_ERROR_LIMIT; i++)
+      recordError(ctx, "p", `P-${i}`, "resume", "resume refused: no worktree");
+    expect(ctx.failed).toBe(true);
+    expect(w.of("tick.error")).toHaveLength(DEFAULT_ERROR_LIMIT + 1);
+    await w.pass();
+    expect(w.of("tick.paused")).toHaveLength(1);
+    expect(w.store.messagesOf(["em"])).toHaveLength(1);
+  });
+
+  test("a call that timed out is a genuine failure, not a deferral", () => {
+    const w = world();
+    const ctx = ctxOf(w);
+    recordError(ctx, "p", "P-1", "card", "tell: no answer within 30 s; cancelled");
+    expect(w.of("tick.error")).toHaveLength(1);
+    expect(w.of("tick.deferral")).toHaveLength(0);
+  });
+
+  test("the error limit is still 50", () => {
+    expect(DEFAULT_ERROR_LIMIT).toBe(50);
+  });
+});
```

## Changed files at HEAD

### .devd/check.json

```
{
  "targeted_tests": ["test/unit/tick/paused-delivery.test.ts"],
  "fix_check": {
    "command": [
      "bun",
      "test",
      "--reporter=junit",
      "--reporter-outfile=.devd/junit.xml",
      "test/unit/tick/paused-delivery.test.ts"
    ],
    "test_files": ["test/unit/tick/paused-delivery.test.ts"],
    "test_ids": [
      "test/unit/tick/paused-delivery.test.ts > a paused tick pass > delivers a pending manager message and does no card work",
      "test/unit/tick/paused-delivery.test.ts > a paused tick pass > the pause notice from the error limit is delivered by the next paused pass",
      "test/unit/tick/paused-delivery.test.ts > expected deferrals > 101 budget deferrals over passes never pause the tick",
      "test/unit/tick/paused-delivery.test.ts > expected deferrals > a mixed pass counts only the genuine failures"
    ]
  }
}
```

### src/cli/tick.ts

```
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  DEFAULT_OWNER_PROMPT_RETENTION_DAYS,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  loadConfig,
  tickEscalation,
} from "../core/config.ts";
import { acquireLock, type Lock } from "../core/locks.ts";
import { JsonlFileLogger } from "../core/log.ts";
import type { Store } from "../core/store.ts";
import { VERSION } from "../core/version.ts";
import { type WorkerClient, workerClient } from "../remote/worker.ts";
import { cleanDoneUnits } from "../sessions/done-cleanup.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../sessions/lifecycle.ts";
import type { SessionRunner } from "../sessions/runner.ts";
import { sessionsLock } from "../sessions/spawn.ts";
import { nudgeStalledPrompts } from "../sessions/stalled-prompt.ts";
import { runAudit } from "../tick/audit.ts";
import { TickCalls } from "../tick/calls.ts";
import { closeBlockedOfDoneCards } from "../tick/close-blocked.ts";
import { requestEmDigest } from "../tick/em-digest.ts";
import { lastDeferred, saveDeferred } from "../tick/fair.ts";
import { checkOrphans } from "../tick/orphans.ts";
import { newTally, recordError, type TickCtx, tickProject } from "../tick/pass.ts";
import { pausedPass } from "../tick/pause.ts";
import { produceRules } from "../tick/rules.ts";
import type { CommandResult, TickSeams } from "../tick/types.ts";
import type { GitRunner } from "../vcs/git.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { openSessionDeps } from "./sessions.ts";
import { cliTransport } from "./spawn.ts";

const USAGE = `usage: devd tick

Runs the lead's loop once, in code, with no model. For each project of the config it reads
\`devd scan --tl <project> --json\` and acts on the Engineers that are gone or blocked: it
resumes one whose process ended (once), resumes one that hit the wall-time limit (once),
raises the review cap and resumes an Engineer blocked on it, and resumes one blocked on a
rebase conflict (once). It stops an Engineer whose card is done and that has been idle for
300 s, starts an Engineer for each ready card until the slot limit refuses, and flags a
landed card that has no closeout after 600 s. It also runs the audit in code: four checks (ready-no-engineer,
blocked-no-ask, stale-message, and a stall check on each running Engineer, TL and EM pane). Each finding
wakes its owner once: the TL for an Engineer, the EM for a TL, the owner for the EM. A line the rules cannot settle is stored as a
tick.flag event.
A flag it cannot settle is queued to the first available eligible level of tick.escalate_to,
subject to the notice cap; owner is always available.
Writes one tick.run event per project. Prints nothing on success.

Runs under the sessions lock: when another devd holds it, tick stores tick.skipped, prints
"tick already running" and exits 0. Exits 1 when the run recorded a tick.error.
`;

/** A tick line has no push tag. A tell to the owner gets BLOCKED unless it has the tag, so the push rules take it. */
export function tagOwnerTell(argv: readonly string[]): readonly string[] {
  const [verb, to, text, ...rest] = argv;
  if (verb !== "tell" || to !== "owner" || text === undefined) return argv;
  if (/^BLOCKED(?:$|[: ])/.test(text.split("\n")[0] ?? "")) return argv;
  return [verb, to, `BLOCKED: ${text}`, ...rest];
}

export type Main = (argv: readonly string[], deps: CliDeps) => Promise<number>;

/** Runs a devd command in this process with its output captured, so nothing is printed. */
async function nested(run: Main, deps: CliDeps, argv: readonly string[]): Promise<CommandResult> {
  let stdout = "";
  let stderr = "";
  const exitCode = await run(argv, {
    ...deps,
    out: (t) => {
      stdout += t;
    },
    err: (t) => {
      stderr += t;
    },
  });
  return { exitCode, stdout, stderr };
}

/** A store whose methods run on the real store, as a wrapper may call them. */
function bound(store: Store): Store {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The lifecycle deps with each runner watched: `landed.value` turns true when a resume succeeds. */
function watched(life: LifecycleDeps, landed: { landed: boolean }): LifecycleDeps {
  const watch = (runner: SessionRunner): SessionRunner =>
    new Proxy(runner, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        if (prop !== "resume") return value.bind(target);
        return async (...args: unknown[]) => {
          const res = await value.apply(target, args);
          if (res.ok) landed.landed = true;
          return res;
        };
      },
    });
  const { runnerFor } = life;
  return {
    ...life,
    runner: watch(life.runner),
    ...(runnerFor === undefined
      ? {}
      : { runnerFor: (machine: string) => watch(runnerFor(machine)) }),
  };
}

/** What one tick pass did: it was skipped because the lock was held, or it ran. */
export type PassResult = { readonly kind: "skipped" } | { readonly kind: "ran"; failed: boolean };

/**
 * One pass of the lead's loop under the sessions lock; the same function `devd tick` and the
 * tick stage of `devd poll` run. A held lock stores `tick.skipped`. `run` is the router's `main`.
 */
export async function tickPass(
  deps: CliDeps,
  config: Config,
  life: LifecycleDeps,
  run: Main,
  calls: TickCalls = new TickCalls(life.clock),
): Promise<PassResult> {
  const { store } = life;
  // One pass at a time: the sessions lock is released around each spawn, so it cannot say so.
  mkdirSync(life.lockDir, { recursive: true });
  const pass = await acquireLock(
    join(life.lockDir, "tick.lock"),
    { timeoutMs: 0 },
    { clock: life.clock },
  );
  if (!pass.ok) {
    store.appendEvent("tick.skipped", {});
    return { kind: "skipped" };
  }
  const lock = await sessionsLock(life, 0);
  if (!lock.ok) {
    pass.value.release();
    store.appendEvent("tick.skipped", {});
    return { kind: "skipped" };
  }
  const held: { lock: Lock | null } = { lock: lock.value };
  try {
    const seams = calls.seams(seamsOf(run, deps, config));
    const resumed = { landed: false };
    const ctx: TickCtx = {
      config,
      tracker: calls.tracker(deps.tracker),
      unlocked: async (body) => {
        held.lock?.release();
        held.lock = null;
        try {
          return await body();
        } finally {
          const again = await sessionsLock(life, calls.remainingMs());
          if (again.ok) held.lock = again.value;
          else ctx.lockLost = again.error;
        }
      },
      lockLost: null,
      store: deps.tick?.store?.(bound(store)) ?? store,
      calls,
      // The deadline is inside the watch, so a resume that passed its deadline is not counted.
      life: watched(calls.life(life), resumed),
      version: deps.version ?? VERSION,
      env: deps.env,
      seams,
      escalation: tickEscalation(config),
      tell: (argv) =>
        calls.slow(
          "tell",
          cardOfTell(argv),
          "tell",
          () =>
            (
              deps.tick?.seams?.tell ??
              ((a: readonly string[]) => nested(run, { ...deps, noRecover: true }, tagOwnerTell(a)))
            )(argv),
          argv.join("\n"),
        ),
      tally: newTally(),
      resumed,
      failed: false,
    };
    calls.onTiming = (t) =>
      ctx.store.appendEvent("tick.timing", { card: t.card, kind: t.call, elapsed_ms: t.ms });
    calls.waitingLanes = lastDeferred(ctx.store).lanes;
    calls.onRefreshFailure = (row, error) =>
      recordError(ctx, row.project ?? "", row.card_id, "card", error);
    deps.tick?.ctx?.(ctx);
    try {
      store.appendEvent("tick.beat", {});
    } catch (e) {
      recordError(ctx, "", null, "record", e instanceof Error ? e.message : String(e));
    }
    runRetention(ctx, devdHome(deps.env));
    try {
      if (pausedPass(ctx.store, config, life.clock.now())) {
        // Mechanical work stays skipped; a pending manager message (the pause notice) is not work.
        await deliverPending(ctx, calls, deps);
        return { kind: "ran", failed: ctx.failed };
      }
    } catch (e) {
      recordError(ctx, "", null, "record", e instanceof Error ? e.message : String(e));
      return { kind: "ran", failed: true };
    }
    await deliverPending(ctx, calls, deps);
    await passProjects(ctx, config, calls);
    saveDeferred(ctx, calls);
    return { kind: "ran", failed: ctx.failed };
  } finally {
    held.lock?.release();
    pass.value.release();
  }
}

/** Tick already holds the sessions lock; recovery must not acquire it again. */
async function deliverPending(ctx: TickCtx, calls: TickCalls, deps: CliDeps): Promise<void> {
  if (ctx.lockLost !== null || calls.expired() || calls.skipSessionRecovery) return;
  try {
    for (const warning of await recoverSessionsLocked(
      ctx.life,
      deps.env,
      null,
      () => !calls.expired(),
      calls.uncheckedSessions,
    ))
      deps.err(`devd tick: warning: ${warning}\n`);
  } catch (e) {
    recordError(ctx, "", null, "session", e instanceof Error ? e.message : String(e));
  }
}

/** The time between two runs of the retention job. */
const RETENTION_EVERY_MS = 24 * 60 * 60 * 1000;

/** The ms of the last run of the retention job, from its marker file; null when none. */
function lastRetentionRun(marker: string): number | null {
  try {
    const n = Number(readFileSync(marker, "utf8").trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Runs the daily retention job when 24 hours have passed since its last run (the first pass
 * runs it at once). The last run is the time in the marker file in the devd home, which a
 * restart keeps; no event is written. An unreadable config skips the job: a retention of 0
 * must not come from a guess. A throw is a tick.error.
 *
 * There is no long-lived devd process to hold a timer: `devd-poll` is a oneshot systemd
 * timer, so each tick pass is the service loop and its first run is the service start. The
 * marker file is the only state that carries from one pass to the next.
 */
function runRetention(ctx: TickCtx, home: string): void {
  try {
    const now = ctx.life.clock.now();
    const marker = join(home, "retention-last-run");
    const last = lastRetentionRun(marker);
    if (last !== null && now - last < RETENTION_EVERY_MS) return;
    const config = loadConfig(join(home, "config.json"));
    if (!config.ok) return;
    const days = config.value.owner_prompt_retention_days ?? DEFAULT_OWNER_PROMPT_RETENTION_DAYS;
    ctx.store.expireRetention(now, days);
    mkdirSync(home, { recursive: true });
    writeFileSync(marker, String(now));
  } catch (e) {
    recordError(ctx, "", null, "record", e instanceof Error ? e.message : String(e));
  }
}

/** The first card id a `devd tell` argv names; empty when it names none. */
function cardOfTell(argv: readonly string[]): string {
  return argv.join(" ").match(/(?<![A-Za-z0-9-])[A-Z][A-Z0-9]*-\d+(?![A-Za-z0-9-])/)?.[0] ?? "";
}

/** Nudges the TL and EM sessions stuck on a permission prompt; a throw is a tick.error. */
async function nudgePrompts(ctx: TickCtx): Promise<void> {
  try {
    // A read or send that failed is retried next pass and is not a tick error.
    await nudgeStalledPrompts({
      store: ctx.store,
      runner: ctx.life.runner,
      tell: ctx.tell,
    });
  } catch (e) {
    recordError(ctx, "", null, "row", e instanceof Error ? e.message : String(e));
  }
}

/** Asks the EM for a digest when one is due; a failure is a tick error. */
function askForDigest(ctx: TickCtx, config: Config): void {
  try {
    requestEmDigest(ctx.store, config, ctx.life.clock.now());
  } catch (e) {
    recordError(ctx, "", null, "record", e instanceof Error ? e.message : String(e));
  }
}

/**
 * Closes the blocked Engineer sessions of Done cards, then stops the unit of each session
 * that ended as done and still runs; a throw is a tick.error.
 */
async function cleanDone(ctx: TickCtx): Promise<void> {
  try {
    await closeBlockedOfDoneCards(ctx);
    await cleanDoneUnits({ ...ctx.life, hq: HQ_MACHINE });
  } catch (e) {
    recordError(ctx, "", null, "row", e instanceof Error ? e.message : String(e));
  }
}

/** The orphan check, then the projects of a pass. Both stop when the pass budget ends. */
export async function passProjects(ctx: TickCtx, config: Config, calls: TickCalls): Promise<void> {
  // The session-alive check goes first: slow tells and reads must not use up its time.
  if (ctx.lockLost === null && !calls.expired()) await checkOrphans(ctx);
  if (ctx.lockLost === null && !calls.expired()) await cleanDone(ctx);
  if (ctx.lockLost === null && !calls.expired()) await nudgePrompts(ctx);
  if (ctx.lockLost === null) askForDigest(ctx, config);
  for (const project of Object.keys(config.projects ?? {}).sort()) {
    if (ctx.lockLost !== null || calls.expired()) break;
    await tickProject(project, ctx, produceRules);
  }
  if (ctx.lockLost === null && !calls.expired()) await runAudit(ctx);
  if (calls.expired()) {
    recordError(ctx, "", null, "row", "the pass budget ended; the rest waits for the next pass");
  }
}

/** The nested commands of a pass: the test seams of `deps`, else `main` in this process. */
function seamsOf(run: Parameters<typeof nested>[0], deps: CliDeps, config: Config): TickSeams {
  const given = deps.tick?.seams;
  return {
    worker: given?.worker ?? hqWorker(deps, config),
    scan: given?.scan ?? ((p) => nested(run, deps, ["scan", "--tl", p, "--json"])),
    raiseCap: given?.raiseCap ?? ((c) => nested(run, deps, ["review", "raise-cap", c])),
    spawn: given?.spawn ?? ((argv, cwd) => nested(run, { ...deps, cwd }, argv)),
    clone: given?.clone ?? hqClone(hqGit(deps, config)),
  };
}

/** Clones the origin of a repo: its `origin` remote, branch `main`, into a new directory. */
export function hqClone(git: GitRunner): NonNullable<TickSeams["clone"]> {
  const step = async (cwd: string, args: string[]): Promise<string | { out: string }> => {
    const res = await git({ cwd, args, timeoutMs: CLONE_MS });
    if (!res.ok) return `git ${args[0]}: ${res.error}`;
    if (res.value.exitCode !== 0)
      return `git ${args[0]} exited ${res.value.exitCode}: ${res.value.stderr.trim()}`;
    return { out: res.value.stdout.trim() };
  };
  return async (repo, dir) => {
    const url = await step(repo, ["remote", "get-url", "origin"]);
    if (typeof url === "string") return url;
    const cloned = await step(repo, ["clone", "--branch", "main", "--", url.out, dir]);
    return typeof cloned === "string" ? cloned : null;
  };
}

/** The git runner of HQ, with devd's own environment. */
function hqGit(deps: CliDeps, config: Config): GitRunner {
  const logger = new JsonlFileLogger(
    config.log_path ?? join(devdHome(deps.env), "devd.log"),
    deps.clock,
  );
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
  return deps.git({ clock: deps.clock, logger, env });
}

/** The longest the origin lookup or the clone may take (ms). */
const CLONE_MS = 300_000;

/** The worker client of HQ, built on the first call from the config machines. */
function hqWorker(deps: CliDeps, config: Config): Pick<WorkerClient, "live" | "stopUnit"> {
  let client: WorkerClient | null = null;
  const get = (): WorkerClient => {
    if (client === null) {
      const home = devdHome(deps.env);
      const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
      client = workerClient(cliTransport({ logger, home, deps }));
    }
    return client;
  };
  return {
    live: (alias, timeoutMs) => get().live(alias, timeoutMs),
    stopUnit: (alias, id, timeoutMs) => get().stopUnit(alias, id, timeoutMs),
  };
}

/** `devd tick`: one pass of the lead's loop. `run` is the router's `main`. */
export async function tickCommand(
  args: readonly string[],
  deps: CliDeps,
  run: Main,
): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([]));
  if (!parsed.ok) {
    deps.err(`devd tick: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    const result = await tickPass(deps, config.value, opened.value, run);
    if (result.kind === "skipped") {
      deps.out("tick already running\n");
      return EXIT_OK;
    }
    return result.failed ? EXIT_FAIL : EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}
```

### src/tick/pass.ts

```
import type { Config, EscalationLevel } from "../core/config.ts";
import type { Store } from "../core/store.ts";
import type { LifecycleDeps } from "../sessions/lifecycle.ts";
import type { TrackerFactory } from "../trackers/tracker.ts";
import type { TickCalls } from "./calls.ts";
import { escalate } from "./escalate.ts";

import type { ReleaseLookups } from "./release-lookups.ts";
import type { CommandResult, TickSeams } from "./types.ts";
import { settleUnsetKeys } from "./unset-keys.ts";

export type TickStage =
  | "scan"
  | "session"
  | "row"
  | "card"
  | "raise"
  | "resume"
  | "record"
  | "escalate"
  | "spawn"
  | "stop"
  | "orphan";

export type TickAction = "resume" | "raise-cap" | "cap-limit" | "stop" | "spawn" | "skip" | "fail";

/** What one project's pass has written so far; `tick.run` reports it. */
export type Tally = {
  rows: number;
  acted: number;
  flags: number;
  notices: number;
  errors: number;
  /** The `tick.error` events the store took; `errors` also counts those it refused. */
  errorEvents: number;
  unreachable: string[];
  flagKeys: string[];
};

/** A flag a pass wrote. */
export type FlagWritten = {
  readonly card: string;
  readonly key: string;
  readonly text: string;
  /** Escalation levels for this flag instead of `tick.escalate_to`. */
  readonly levels?: readonly EscalationLevel[];
  /** Milliseconds to wait before moving up a level, instead of `tick.escalate_after_ticks`. */
  readonly waitMs?: number;
};

export type TickCtx = {
  readonly config: Config;
  /** Builds the tracker of a project's connection. */
  readonly tracker: TrackerFactory;
  /**
   * Runs `body` with the sessions lock released, as a nested command that takes the lock
   * itself needs, then takes the lock again. When it cannot, `lockLost` holds the reason.
   */
  readonly unlocked: <T>(body: () => Promise<T>) => Promise<T>;
  /** Set when the sessions lock could not be taken again; the pass ends. */
  lockLost: string | null;
  readonly store: Store;
  /** The deadlines of this pass; `life`, `seams` and `tell` already run through them. A test ctx may leave it out. */
  readonly calls?: TickCalls;
  readonly life: LifecycleDeps;
  /** The version of the devd that runs this pass: HQ's installed version. */
  readonly version: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly seams: TickSeams;
  /** The levels a flag goes up through, and the `tick.run`s it waits between them. */
  readonly escalation: {
    readonly to: readonly EscalationLevel[];
    readonly afterTicks: number;
    /** Notices per project in a rolling hour; default 10 when unset. */
    readonly noticesPerHour?: number;
  };
  /** Runs `devd <argv>` in this process with its output captured. */
  readonly tell: (argv: readonly string[]) => Promise<CommandResult>;
  /** The GitHub lookups of the release recovery; a tick without them cannot recover a run. */
  readonly releaseLookups?: ReleaseLookups;
  /** A test seam of the matrix rule, called after its reservation read and before the append. */
  readonly matrixAfterRead?: () => void;
  /** The tally of the project being passed. */
  tally: Tally;
  /** Set when a runner `resume` succeeded; the rules reset it before each resume. */
  readonly resumed: { landed: boolean };
  /** True once the run recorded a `tick.error` (or could not). */
  failed: boolean;
};

/** True once the pass budget has ended: no rule takes a new row. */
export const budgetEnded = (ctx: Pick<TickCtx, "calls">): boolean => ctx.calls?.expired() === true;

export const newTally = (): Tally => ({
  rows: 0,
  acted: 0,
  flags: 0,
  notices: 0,
  errors: 0,
  errorEvents: 0,
  unreachable: [],
  flagKeys: [],
});

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The words of an expected deferral: the pass ran out of budget or quota and the work waits. */
const DEFERRAL_MARKERS: readonly string[] = [
  "the pass budget has ended",
  "the pass budget ended",
  "the rest waits for the next pass",
  "the pass already started",
  "less than 10 s of the pass budget is left",
];

/** True when `error` says the work was put off for the next pass, not that it failed. */
const isDeferral = (error: string): boolean => DEFERRAL_MARKERS.some((m) => error.includes(m));

/**
 * Records a `tick.error`. An expected deferral is a `tick.deferral` event instead: it does
 * not fail the run and does not count toward the error limit. A store that cannot take it still marks the run as failed. */
export function recordError(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  card: string | null,
  stage: TickStage,
  error: string,
  extra: Readonly<Record<string, string>> = {},
): void {
  if (isDeferral(error)) {
    try {
      ctx.store.appendEvent("tick.deferral", { project, card, stage, error, ...extra });
    } catch {
      // A deferral that cannot be written is only a missing note.
    }
    return;
  }
  ctx.failed = true;
  ctx.tally.errors++;
  try {
    ctx.store.appendEvent("tick.error", { project, card, stage, error, ...extra });
    ctx.tally.errorEvents++;
  } catch {
    // Nothing else can take the record.
  }
}

/** Appends `tick.flag`; a failed append is a `record` error. */
export function recordFlag(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  flag: FlagWritten,
): FlagWritten | null {
  try {
    ctx.store.appendEvent("tick.flag", {
      project,
      card: flag.card,
      key: flag.key,
      text: flag.text,
    });
  } catch (e) {
    recordError(ctx, project, flag.card, "record", messageOf(e));
    return null;
  }
  ctx.tally.flags++;
  ctx.tally.flagKeys.push(flag.key);
  return flag;
}

/** Appends `tick.act`; a failed append is a `record` error. True when it was written. */
export function recordAct(
  ctx: Pick<TickCtx, "failed" | "tally" | "store">,
  project: string,
  act: {
    readonly key: string;
    readonly card: string;
    readonly session: string | null;
    readonly action: TickAction;
  },
): boolean {
  try {
    ctx.store.appendEvent("tick.act", { ...act });
  } catch (e) {
    recordError(ctx, project, act.card, "record", messageOf(e));
    return false;
  }
  ctx.tally.acted++;
  return true;
}

/** The rules of a pass: runs them for `project` and returns the flags they wrote. */
export type Produce = (project: string, ctx: TickCtx) => Promise<readonly FlagWritten[]>;

/**
 * One project's pass: `produce` runs the rules, then one `tick.run` is written, also when
 * the rules failed. A `tick.run` the store refuses is a `record` error.
 */
export async function tickProject(
  project: string,
  ctx: TickCtx,
  produce: Produce,
): Promise<readonly FlagWritten[]> {
  ctx.tally = newTally();
  let flags: readonly FlagWritten[] = [];
  try {
    settleUnsetKeys(ctx);
    flags = await produce(project, ctx);
  } catch (e) {
    recordError(ctx, project, null, "row", messageOf(e));
  }
  await escalate(project, ctx, flags, (card, error) =>
    recordError(ctx, project, card, "escalate", error),
  );
  const t = ctx.tally;
  let stored = false;
  try {
    ctx.store.appendEvent("tick.run", {
      project,
      flag_keys: t.flagKeys,
      rows: t.rows,
      acted: t.acted,
      flags: t.flags,
      notices: t.notices,
      errors: t.errors,
      ...(t.errorEvents > 0 ? { error_events: t.errorEvents } : {}),
      unreachable: t.unreachable,
    });
    stored = true;
  } catch (e) {
    recordError(ctx, project, null, "record", messageOf(e));
  }
  if (t.errorEvents > 0) await tellRepeatedError(project, ctx, stored);
  return flags;
}

/** The passes in a row with a `tick.error` at which the EM is told. */
const ERROR_RUN_TELL = 3;

/**
 * The passes in a row, newest first, whose `tick.run` holds a stored `tick.error`, and the id
 * of the clean `tick.run` that ends the run (0 when none). A pass whose own `tick.run` the
 * store refused is not among the runs; it still counts.
 */
function errorStreak(
  store: Store,
  project: string,
  stored: boolean,
): { streak: number; since: number } {
  const runs = store.eventsOfKind("tick.run").filter((e) => e.data.project === project);
  let streak = stored ? 0 : 1;
  for (const run of runs.reverse()) {
    const n = run.data.error_events;
    if (typeof n !== "number" || n <= 0) return { streak, since: run.id };
    streak++;
  }
  return { streak, since: 0 };
}

/**
 * Tells the EM once when `ERROR_RUN_TELL` passes in a row each wrote a `tick.error`
 * event. The count reads the stored `tick.run`s, as each tick is a new process; the pass in hand is the
 * newest of them. The same error text is not told again in a run; a pass with no
 * `tick.error` ends the run. A failed tell is a `tick.error` and is tried again next pass.
 */
async function tellRepeatedError(project: string, ctx: TickCtx, stored: boolean): Promise<void> {
  try {
    const { streak, since } = errorStreak(ctx.store, project, stored);
    if (streak < ERROR_RUN_TELL) return;
    const newest = ctx.store
      .eventsOfKind("tick.error")
      .filter((e) => e.data.project === project)
      .pop();
    if (newest === undefined) return;
    const text = String(newest.data.error);
    const card = newest.data.card === null ? "none" : String(newest.data.card);
    const alerts = ctx.store
      .eventsOfKind("tick.error-run")
      .filter((e) => e.data.project === project && e.id > since);
    if (alerts[alerts.length - 1]?.data.error === text) return;
    const line = `devd tick: ${project} had a tick.error on ${streak} passes in a row: ${text} (card ${card})`;
    const res = await ctx.tell(["tell", "em", line]);
    if (res.exitCode !== 0) {
      recordError(
        ctx,
        project,
        null,
        "record",
        `tell em failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
      return;
    }
    ctx.store.appendEvent("tick.error-run", {
      project,
      error: text,
      card: newest.data.card ?? null,
    });
  } catch (e) {
    recordError(ctx, project, null, "record", messageOf(e));
  }
}
```

### test/unit/tick/pass-budget.test.ts

```
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type CallsLib = typeof import("../../../src/tick/calls.ts");
type ScopeLib = typeof import("../../../src/core/call-scope.ts");

let currentCallScope: ScopeLib["currentCallScope"] = () => undefined;

/** The new modules load inside the test, so a base without them fails by assertion. */
async function lib(): Promise<CallsLib> {
  const calls = await import("../../../src/tick/calls.ts").catch(() => null);
  const scope = await import("../../../src/core/call-scope.ts").catch(() => null);
  expect(calls?.TickCalls).toBeDefined();
  expect(scope?.currentCallScope).toBeDefined();
  if (calls === null || scope === null) throw new Error("the call modules are missing");
  currentCallScope = scope.currentCallScope;
  return calls;
}

const NONE: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function until(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 5_000 && !cond(); i++) await turn();
  if (!cond()) throw new Error(`never happened: ${what}`);
}

/** A pass over `projects`, where `hangs` names the projects whose scan never answers. */
async function world(
  projects: string[],
  hangs: ReadonlySet<string>,
  ctxHook?: (ctx: TickCtx) => void,
  extra: {
    readonly rows?: readonly Record<string, unknown>[];
    readonly config?: Config;
    readonly tracker?: TrackerFactory;
    readonly runner?: StubRunner;
  } = {},
) {
  const mod = await lib();
  const dir = tempDir();
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const scanned: string[] = [];
  const scoped: boolean[] = [];
  /** For each function a call reached: the deadline of its call scope in ms, or -1 for none. */
  const seen = new Map<string, number>();
  const note = (name: string) => seen.set(name, currentCallScope()?.limitMs ?? -1);
  const noted = <T>(name: string, value: T): T => {
    note(name);
    return value;
  };
  const config: Config = extra.config ?? {
    projects: Object.fromEntries(projects.map((p) => [p, { repo: `/r/${p}` }])),
  };
  const rowsJson: CommandResult = {
    exitCode: 0,
    stdout: JSON.stringify({ rows: extra.rows ?? [] }),
    stderr: "",
  };
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Proxy(extra.runner ?? new StubRunner(), {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          note(`runner.${String(prop)}`);
          return value.apply(target, args);
        };
      },
    }),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir, DEVD_TEST_KEY: "k" },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker:
      extra.tracker ??
      (() => {
        throw new Error("no tracker");
      }),
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    tick: {
      ctx: ctxHook,
      seams: {
        scan: async (project) => {
          scanned.push(project);
          scoped.push(currentCallScope() !== undefined);
          note("scan");
          return hangs.has(project) ? new Promise<CommandResult>(() => {}) : rowsJson;
        },
        raiseCap: async () => noted("raiseCap", NONE),
        spawn: async () => noted("spawn", NONE),
        worker: {
          live: async () =>
            noted(
              "worker.live",
              ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
            ),
          stopUnit: async () =>
            noted("worker.stopUnit", ok({ result: "stopped", session_id: "s" })),
        },
        tell: async () => noted("tell", NONE),
      },
    },
  };
  const lockPath = join(life.lockDir, "spawn.lock");
  /** Tries the lock as a second devd process would: no waiting. */
  const tryLock = async () => {
    const got = await acquireLock(lockPath, { timeoutMs: 0 }, { clock });
    got.ok && got.value.release();
    return got.ok;
  };
  const errors = () => store.eventsOfKind("tick.error").map((e) => String(e.data.error));
  return {
    CALL_MS: mod.TICK_CALL_DEADLINE_MS,
    PASS_MS: mod.TICK_PASS_BUDGET_MS,
    seen,
    clock,
    store,
    life,
    deps,
    scanned,
    scoped,
    tryLock,
    errors,
    config,
    lockPath,
  };
}

describe("tick pass with a hung call", () => {
  test("holds spawn.lock while a call in the middle hangs, cuts it at 30 s, handles the rows around it, then frees the lock", async () => {
    const w = await world(["a", "b", "c"], new Set(["b"]));
    const pass = tickPass(w.deps, w.config, w.life, main);
    await until("the hung scan began", () => w.scanned.includes("b"));
    expect(w.scanned).toEqual(["a", "b"]);
    // A second lock holder opens its own file description, as a second devd process does.
    expect(await w.tryLock()).toBe(false);
    w.clock.advance(w.CALL_MS - 1);
    await turn();
    expect(w.scanned).toEqual(["a", "b"]);
    expect(await w.tryLock()).toBe(false);
    w.clock.advance(1);
    const result = await pass;
    expect(result.kind).toBe("ran");
    expect(w.scanned).toEqual(["a", "b", "c"]);
    expect(w.errors().some((e) => e.includes("scan: no answer within 30 s; cancelled"))).toBe(true);
    expect(await w.tryLock()).toBe(true);
    expect([...w.seen.values()].every((limit) => limit > 0)).toBe(true);
  });

  test("with every row hung, stops taking rows at 150 s and frees the lock before the 180 s service timeout", async () => {
    const names = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const w = await world(names, new Set(names));
    const start = w.clock.now();
    const pass = tickPass(w.deps, w.config, w.life, main);
    for (let n = 1; n <= 5; n++) {
      await until(`scan ${n} began`, () => w.scanned.length === n);
      expect(await w.tryLock()).toBe(false);
      w.clock.advance(w.CALL_MS);
    }
    await pass;
    expect(w.clock.now() - start).toBe(w.PASS_MS);
    expect(w.scanned).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(await w.tryLock()).toBe(true);
    // The end of the budget is an expected deferral, not a fault that counts toward the pause.
    const deferred = w.store.eventsOfKind("tick.deferral").map((e) => String(e.data.error));
    expect(deferred.some((e) => e.includes("the pass budget ended"))).toBe(true);
  });

  test("every call the pass context offers reaches its function inside a deadline", async () => {
    const ref = { sessionId: "s1", name: "eng:A-1", runtime: "claude", handle: "h" };
    const w = await world(["a"], new Set(), async (ctx) => {
      await ctx.seams.worker.live("m1");
      await ctx.seams.worker.stopUnit("m1", "s1");
      await ctx.seams.raiseCap("A-1");
      await ctx.seams.spawn([], "/r");
      await ctx.tell(["tell", "owner", "x"]);
      for (const m of [
        "start",
        "stop",
        "resume",
        "status",
        "usage",
        "buckets",
        "idle",
        "pane",
        "sendKeys",
        "activity",
        "machineSessions",
        "outsideWork",
        "detach",
        "once",
      ]) {
        await Reflect.get(ctx.life.runner, m)(ref, 40, {});
      }
    });
    await tickPass(w.deps, w.config, w.life, main);
    // Let the hook's calls finish: it is not awaited by the pass.
    await until("the calls ran", () => w.seen.size >= 19);
    const bare = [...w.seen.entries()].filter(([, limit]) => limit <= 0);
    expect(bare).toEqual([]);
    // Only the spawn runs whole nested commands; it gets at most the pass budget.
    const long = [...w.seen.entries()].filter(([, limit]) => limit > w.CALL_MS);
    expect(long.map(([name]) => name)).toEqual(["spawn"]);
    expect(w.seen.get("spawn") ?? 0).toBeLessThanOrEqual(w.PASS_MS);
  });

  test("the stop path of a real pass runs the tracker read, the status and the stop inside deadlines", async () => {
    const { FakeTracker, fakeFactory } = await import("../../helpers/fake-tracker.ts");
    const tracker = new FakeTracker([
      { id: "parked", name: "Parked", type: "backlog" },
      { id: "queued", name: "Queued" },
      { id: "doing", name: "Doing" },
      { id: "checking", name: "Checking" },
      { id: "done", name: "Done" },
    ]);
    tracker.put("A-1", "Done", "t", "body\n");
    const states = {
      ready: "Queued",
      in_progress: "Doing",
      in_review: "Checking",
      done: "Done",
      backlog: "Parked",
    };
    const config: Config = {
      connections: {
        one: { kind: "linear", workspace: "w", team: "A", api_key_env: "DEVD_TEST_KEY", states },
      },
      projects: { p1: { repo: "o/one", connection: "one", tracker_project: "P" } },
    };
    // Every method of the tracker notes whether it ran inside a call scope.
    const { factory } = fakeFactory({ one: tracker });
    const noting: TrackerFactory = (name, connection, key) => {
      const real = factory(name, connection, key);
      return new Proxy(real, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            seenRef.set(`tracker.${String(prop)}`, currentCallScope()?.limitMs ?? -1);
            return value.apply(target, args);
          };
        },
      });
    };
    const seenRef = new Map<string, number>();
    const row = {
      card_id: "A-1",
      machine: "hq",
      state: "running",
      attention: "ok",
      idle_s: 400,
      tool_running: false,
    };
    const stub = new StubRunner();
    stub.status_.set("s1", "running");
    const w = await world(["p1"], new Set(), undefined, {
      rows: [row],
      config,
      tracker: noting,
      runner: stub,
    });
    w.store.insertSession({
      session_id: "s1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: 1,
    });
    await tickPass(w.deps, w.config, w.life, main);
    const all = new Map([...w.seen, ...seenRef]);
    for (const name of ["scan", "tracker.card", "runner.status", "runner.stop"]) {
      const limit = all.get(name);
      expect(limit).toBeDefined();
      expect(limit ?? -1).toBeGreaterThan(0);
      expect(limit ?? Number.MAX_SAFE_INTEGER).toBeLessThanOrEqual(w.CALL_MS);
    }
    expect(w.store.eventsOfKind("tick.act").map((e) => e.data.action)).toEqual(["stop"]);
  });

  test("the sessions lock is free after a pass, so a command can take it", async () => {
    const w = await world(["a"], new Set());
    await tickPass(w.deps, w.config, w.life, main);
    const lock = await sessionsLock(w.life, 0);
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.value.release();
  });
});
```

### test/unit/tick/paused-delivery.test.ts

```
/** A paused tick still delivers the manager's pending messages; expected deferrals are not faults. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, recordError } from "../../../src/tick/pass.ts";
import { DEFAULT_ERROR_LIMIT } from "../../../src/tick/pause.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_700_000_000_000;
const EMPTY: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
const EM_SID = "00000000-0000-4000-8000-0000000000e1";

class Pane extends StubRunner {
  override async activity() {
    return ok({ quiet_s: 60, tool_running: false });
  }
}

function world() {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const config: Config = { projects: { p: { repo: "/r/p" } } };
  const typed: string[] = [];
  let scans = 0;
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Pane(),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    waitsDir: join(dir, "waits"),
    typeInto: async (_row, text) => {
      typed.push(text);
      return null;
    },
  };
  store.insertSession({
    session_id: EM_SID,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: NOW - 1000,
  });
  store.setIdleSince(EM_SID, NOW - 500);
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir, DEVD_TEST_KEY: "k" },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => {
          scans++;
          return EMPTY;
        },
        raiseCap: async () => EMPTY,
        spawn: async () => EMPTY,
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async () => EMPTY,
      },
    },
  };
  const errors = (n: number, error = "boom") => {
    for (let i = 0; i < n; i++)
      store.appendEvent("tick.error", { project: "p", card: `P-${i}`, stage: "row", error });
  };
  const pass = () => tickPass(deps, config, life, main);
  return {
    store,
    errors,
    pass,
    typed,
    scans: () => scans,
    of: (k: string) => store.eventsOfKind(k),
  };
}

describe("a paused tick pass", () => {
  test("delivers a pending manager message and does no card work", async () => {
    const w = world();
    w.store.appendEvent("tick.paused", { count: 51, limit: 50, error: "x", card: "" });
    w.store.addMessage({ type: "message", from: "tl:p", to: "em", text: "hello" });
    await w.pass();
    expect(w.scans()).toBe(0);
    expect(w.typed.length).toBe(1);
    expect(w.typed[0]).toContain(String(w.store.pendingMessages(["em"])[0]?.id));
  });

  test("the pause notice from the error limit is delivered by the next paused pass", async () => {
    const w = world();
    w.errors(DEFAULT_ERROR_LIMIT + 1);
    await w.pass();
    expect(w.of("tick.paused")).toHaveLength(1);
    expect(w.store.pendingMessages(["em"])).toHaveLength(1);
    await w.pass();
    expect(w.scans()).toBe(0);
    expect(w.typed.length).toBe(1);
    expect(w.of("tick.resumed")).toHaveLength(0);
  });
});

describe("expected deferrals", () => {
  const ctxOf = (w: ReturnType<typeof world>) => ({
    failed: false,
    tally: newTally(),
    store: w.store,
  });

  test("101 budget deferrals over passes never pause the tick", async () => {
    const w = world();
    const ctx = ctxOf(w);
    for (let i = 0; i < 101; i++)
      recordError(ctx, "p", `P-${i}`, "card", "tell: the pass budget has ended");
    recordError(ctx, "", null, "row", "the pass budget ended; the rest waits for the next pass");
    expect(ctx.failed).toBe(false);
    expect(w.of("tick.error")).toHaveLength(0);
    expect(w.of("tick.deferral")).toHaveLength(102);
    await w.pass();
    expect(w.of("tick.paused")).toHaveLength(0);
    expect(w.scans()).toBe(1);
  });

  test("a mixed pass counts only the genuine failures", async () => {
    const w = world();
    const ctx = ctxOf(w);
    for (let i = 0; i < 200; i++)
      recordError(ctx, "p", null, "card", "x: the pass budget has ended");
    w.errors(DEFAULT_ERROR_LIMIT);
    await w.pass();
    expect(w.of("tick.paused")).toHaveLength(0);
  });

  test("a genuine failure still counts, and one past the limit pauses and tells the EM", async () => {
    const w = world();
    const ctx = ctxOf(w);
    for (let i = 0; i <= DEFAULT_ERROR_LIMIT; i++)
      recordError(ctx, "p", `P-${i}`, "resume", "resume refused: no worktree");
    expect(ctx.failed).toBe(true);
    expect(w.of("tick.error")).toHaveLength(DEFAULT_ERROR_LIMIT + 1);
    await w.pass();
    expect(w.of("tick.paused")).toHaveLength(1);
    expect(w.store.messagesOf(["em"])).toHaveLength(1);
  });

  test("a call that timed out is a genuine failure, not a deferral", () => {
    const w = world();
    const ctx = ctxOf(w);
    recordError(ctx, "p", "P-1", "card", "tell: no answer within 30 s; cancelled");
    expect(w.of("tick.error")).toHaveLength(1);
    expect(w.of("tick.deferral")).toHaveLength(0);
  });

  test("the error limit is still 50", () => {
    expect(DEFAULT_ERROR_LIMIT).toBe(50);
  });
});
```