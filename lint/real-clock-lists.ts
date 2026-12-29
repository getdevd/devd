/**
 * The paths under test/ that may name `systemClock` (the real-clock rule of
 * lint/test-hygiene.ts). Exact paths, relative to the repo root.
 */

/** Files that keep a real clock for good, each with its reason. */
export const REAL_CLOCK_ALLOWED: readonly string[] = [
  // Helpers that run or watch real children and real time.
  "test/helpers/proc.ts", // waits on real child processes
  "test/helpers/race.ts", // races real operations against a real deadline
  "test/helpers/env.ts", // builds the child env and hands the real clock to children
  "test/helpers/cli.ts", // exec() of a real child needs a real timeout
  "test/helpers/engineer-repo.ts", // drives a real git repo and real commands
  "test/helpers/supervised-clock.ts", // wraps the real clock to supervise a test's waits
  "test/fixtures/detached-recovery-entry.fixture.ts", // waits for the real parent to exit
  "test/integration/cli/detached-recovery-process.test.ts", // supervises real children
  // Workers: a real child process that needs a real clock of its own.
  "test/helpers/backup-writer.worker.ts", // a real writer process that commits to the store until stopped
  "test/integration/core/lock-contender.worker.ts",
  "test/integration/core/lock-holder.worker.ts",
  "test/integration/gates/review-cli.worker.ts",
  "test/integration/messages/answer-race.worker.ts",
  "test/integration/sessions/done-detach.worker.ts",
  "test/integration/sessions/trust.worker.ts",
  "test/integration/sessions/versions.worker.ts", // real git, bun and devd children need real deadlines
];
