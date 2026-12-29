import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import type { Store } from "../core/store.ts";
import type { CodeHost } from "../vcs/code-host.ts";

export type RerunOutcome =
  | { readonly kind: "rerun"; readonly commit: string; readonly checks: readonly string[] }
  | { readonly kind: "refused"; readonly reason: string };

const refuse = (reason: string): RerunOutcome => ({ kind: "refused", reason });

/**
 * Reruns the failed check runs of the commit the card shipped last, once per commit. It needs
 * a cause that is not blank. Each rerun stores one `ship.ci-rerun` event with the card, the
 * commit, the check and the cause. devd never calls it by itself.
 */
export async function rerunFailedCi(
  store: Store,
  host: CodeHost,
  req: {
    readonly card: string;
    readonly cause: string;
    readonly lockDir: string;
    readonly clock: Clock;
  },
): Promise<RerunOutcome> {
  const cause = req.cause.trim();
  if (cause === "") return refuse("--rerun-ci needs a --cause that is not blank");
  const pushed = store
    .eventsOfKind("ship.pushed")
    .reverse()
    .find((e) => e.data.card === req.card && typeof e.data.commit === "string");
  const commit = pushed?.data.commit;
  if (typeof commit !== "string") return refuse(`${req.card} has no shipped commit`);
  // One caller at a time per commit: the once-only check and its event are one step.
  mkdirSync(req.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(req.lockDir, `ci-rerun-${commit}.lock`),
    { timeoutMs: 30_000, pollMs: 20 },
    { clock: req.clock },
  );
  if (!lock.ok) return refuse(describeLockError(lock.error));
  try {
    return await rerunLocked(store, host, req.card, commit, cause, pushed?.data.repo);
  } finally {
    lock.value.release();
  }
}

async function rerunLocked(
  store: Store,
  host: CodeHost,
  card: string,
  commit: string,
  cause: string,
  repo: unknown,
): Promise<RerunOutcome> {
  if (store.eventsOfKind("ship.ci-rerun").some((e) => e.data.commit === commit))
    return refuse(`the checks of ${commit} were rerun once already`);
  const read = await host.checksAt(commit);
  if (read.kind === "unreadable")
    return refuse(`the checks of ${commit} are unreadable: ${read.detail}`);
  // A rerun is a new result with a greater id: only the latest result of a name counts.
  const latest = new Map<string, (typeof read.value)[number]>();
  for (const r of read.value) if (r.source === "check-run") latest.set(r.name, r);
  const failed = [...latest.values()].filter((r) => r.state === "failure");
  if (failed.length === 0) return refuse(`${commit} has no failed check run to rerun`);
  if (host.rerunCheck === undefined) return refuse("this code host cannot rerun a check");
  const done: string[] = [];
  for (const r of failed) {
    const res = await host.rerunCheck(r.jobId ?? r.id);
    if (!res.ok) return refuse(`rerun of ${r.name} failed: ${res.error.detail}`);
    store.appendEvent("ship.ci-rerun", { card: card, commit, check: r.name, cause, result: r.id });
    done.push(r.name);
    // The commit has checks to watch again: tick reads it and reports the rerun result.
    if (typeof repo === "string") store.recordCiRead(repo, commit, 0, false);
  }
  return { kind: "rerun", commit, checks: done };
}
