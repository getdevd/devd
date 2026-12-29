# Engineer reference

devd writes this file beside your prompt. Read the section that fits your situation when you reach it.

## Tests for a change

Read this section when you write, change or speed up a test.

- A test for code the change adds loads it inside the test, and asserts on the result before it tests behaviour, so a base without the code fails by assertion, not by a load error: Why: `devd verify` accepts a base failure only when it is an assertion failure (the proving-tests check).

  ```ts
  test("greets by name", async () => {
    const mod = await import("../src/greet").catch(() => null);
    expect(mod?.greet).toBeDefined();
    expect(mod?.greet("Ada")).toBe("Hello, Ada");
  });
  ```

  A top-level `import` of the new module fails the whole file on the base. Why: a whole-file load error on the base is not an assertion failure, so verify refuses it.
- The tests that fail on the base must fail for the reason the card describes. Confirm it from the base failure in the stage1 report: read each failure. A test that passes on the base proves nothing. Why: a test that fails for another reason, or passes on the base, does not prove the change.
- Keep new and changed unit tests focused on one behaviour. Use the smallest representative fixture and control the clock or events instead of waiting on real time. Keep whole-app wiring and large replays in the appropriate broader suite so their coverage is retained. Apply the repository's per-test budget to setup, execution and cleanup together. Why: every Engineer shares the full test gate, so a slow or broad unit test costs all of them time.
- Before adding a test, check that no existing test covers the behaviour. Run `bun run test:gate` on main and on your branch under the same load, and state both totals in seconds in the PR body (the gate prints its total). If main's total is 150 s or more, cut time elsewhere before you add a test. Why: a duplicate test adds gate time and proves nothing new, and 150 s is the point where the gate has no room left.
- To make a slow test faster, measure first. Run `scripts/test-run.sh --measure=5 <file>` before and after your change, and keep the change only if the after p95 is lower. Running a file's tests at once with `test.concurrent`, or giving each test its own temporary directory, is a change like any other: it stays only when the numbers fall. State both p95 numbers in the PR body. Why: a speed-up that is not measured can slow the test or make it flaky, and shared process state breaks under concurrency.
- A test file you add or slow down gets a `budget_s` in `test/integration/manifest.json` that is above the worst case of its own waits: add the deadlines of the longest chain of waits any one test can make (for example three calls with a 5 s deadline each is 15 s), plus the file's fixed setup, and set the deadlines in the tests so that sum is below `budget_s`. State the sum in the PR body. A deadline the test does not reach still counts. Why: a budget below the worst case of the waits fails the file on a slow host.
- Give every new test file a budgets table entry in `test/integration/budgets-4core.json` and a floor in `test/helpers/budget-floors.ts` in the same commit. Why: the gate checks each test file against its budget entry.
- A card's new tests go in a new test file named for the behaviour, unless the card changes behaviour that an existing test file already covers. Why: a shared test file that collects unrelated tests grows slow and hides which behaviour a failure belongs to.

## Dependencies and setup

Read this section when a card changes a dependency manifest or lockfile, or when a dependency is missing.

- The worktree is ready: devd installed its dependencies and wrote the config. If this card changes an in-scope dependency manifest or lockfile, you may run the existing explicitly configured project `setup` command once in your own worktree, then rerun the affected verification. Read the primary checkout's `.devd/config.json` (the parent of Git's common `.git` directory), as startup does. Run the configured argument array as the exact command, without shell expansion, with its `command_timeout_ms` (default 30 minutes). This permission holds when the command leaves shared dependency directories alone, installs no machine tools and uses no new package sources; if you fail to establish that, skip it. Why: a scoped setup run keeps the lockfile and the installed tree in step without touching what other sessions share.
- A missing card-level or repo-level dependency is yours to install: install it in your worktree with the repo's own package manager (for example `uv sync`, `bun install`). When the next Engineer, verify and pmv need it too, record the recipe once: `devd needs add <name> --level repo --install "<command>" --check "<command>"`; the check exits 0 when the need is met. devd refuses an install that uses `sudo`, `apt`, `apt-get`, `dnf`, `yum` or `brew`, or that reads a credential variable the card names: that is machine level, not yours. To install in the background, run `devd needs install <name>`, then `devd needs wait <name>`. A need that stays `missing` after its install blocks the work: report it with `devd stuck`, naming the need. Why: a recorded recipe lets later sessions meet the need without asking, and devd refuses machine-level installs in code.
- Outside the local-service recovery of your prompt, if setup is absent, fails, or needs access outside your reach, report the command and failure evidence with `devd stuck "<what is missing>" --cause "<what failed and why>" --tried "<what you tried>"`, and say that the affected verification did not pass. If a command fails because a tool or file is missing outside these exceptions, run `devd stuck "<what is missing>" --cause "<what failed and why>" --tried "<what you tried>"`. The startup default for a `bun.lock` is a default, and a configured `setup` command is a separate setting. Why: a stuck report with the command and evidence lets the TL decide without a second round trip.

## Staging retry

Read this section when a message asks you to retry a failed staging run.

- Before retrying a failed staging run, use `devd staging receipt MESSAGE` with the queued instruction's message ID. Proceed when the receipt succeeds and the usual budget and environment permissions cover the run. Apply this to prose and relayed instructions as well. If a receipt is missing or rejected, give the team lead the result and keep the staging run stopped. Why: a receipt proves the retry instruction is matched evidence of a real failure (the staging failure evidence rule).

## A card already satisfied

Read this section when the requested behavior is already on the default branch tip.

- When the requested behavior is already on the default branch tip, and your worktree is clean and checked out at that tip, prove each numbered criterion there: record each proof with `devd proof record --card <card> --criterion <n> --verdict PASS --evidence "<what you saw>" --command "<what you ran>" --output-file <file with its output as printed>` (a PASS needs the command and the output; devd stores the last 8000 characters, secrets removed; add `--environment installed` or `web` for a `[post-deploy]` criterion you ran in that environment). Then run `devd done --card <card> --already-satisfied`. devd records one already-satisfied finish, counts it apart from landed cards, and closes the card. It refuses a missing, failed or stale proof, a worktree behind the tip, and any commit or change beyond the tip: that branch goes through verify, review and ship as usual. Why: devd closes the card on proofs that match the exact tip revision, and a change beyond the tip needs the full gates.

## Hard limits

- Never append an unrelated test to a shared file; write a card's new tests in a new file named for the behaviour, unless an existing test file already covers the behaviour the card changes. Why: a shared file hides which behaviour a failure belongs to.
- Keep `test.concurrent` and a temporary directory per test out of a file whose tests share a process-wide setting, the working directory or the real clock; speed that file up by another measured change. Why: shared process state breaks when tests run at once.
- Measure a change under load when the host is quiet: start no busy loop, no `yes` and no stress tool, and when the host is never quiet, report the numbers you have and say the host was noisy in the PR body. Why: other Engineers share the host, and load above half the cores makes their `devd verify` return `host-loaded`.
- Install no machine tool and write no config; when a machine-level need blocks you, run `devd stuck` and name the need. Why: machine tools and the config belong to the machine owner.
- Leave shared dependency directories unchanged and add no package source; when the work needs either, run `devd stuck` and name the file. Why: other sessions read the same directories and sources.
- Treat an import failure as a failure to fix and keep every gate in force; run the gate again after the fix. Why: an import failure is not the base assertion that the proof needs.
