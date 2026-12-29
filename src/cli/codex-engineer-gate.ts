import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import {
  CODEX_PUBLICATION_TIMEOUT_MS,
  CodexReviewInput,
  type CodexVerifyInput,
} from "../remote/worker.ts";
import { CodexRebasePlan } from "../sessions/codex/handoff.ts";
import {
  type CodexStaging,
  exportCodexStaging,
  rebaseCodexStaging,
} from "../sessions/codex/staging.ts";
import { readCodexStagingRecord } from "../sessions/codex/staging-record.ts";
import { type CliDeps, EXIT_FAIL, EXIT_RETRY } from "./deps.ts";
import { describeHqError, hqCallOf } from "./hq-call.ts";

export const ReviewOperation = z.strictObject({ review: CodexReviewInput });
export const ShipOperation = z.strictObject({
  ship: z.strictObject({
    follow: z.boolean(),
    timeout: z.number().int().min(1).max(3600).optional(),
  }),
});
export type ShipOperation = z.infer<typeof ShipOperation>;

function fail(deps: CliDeps, reason: string): number {
  deps.err(`devd Codex handoff: ${reason}\n`);
  return EXIT_FAIL;
}

/** Prepare the worker-local artifact in the Engineer sandbox before invoking the coordinator. */
export async function publishBeforeCodexGate(
  deps: CliDeps,
  card: string,
  operation: CodexVerifyInput | z.infer<typeof ReviewOperation> | ShipOperation,
  retryAfterRebase = true,
): Promise<number> {
  const call = hqCallOf(deps);
  const session = deps.env.DEVD_SESSION_ID;
  const worktree = deps.env.DEVD_WORKTREE;
  if (
    call === null ||
    session === undefined ||
    worktree === undefined ||
    deps.env.DEVD_CARD !== card
  )
    return fail(deps, "the command requires the assigned worker card and coordinator");
  const home = devdHome(deps.env);
  const record = await readCodexStagingRecord(join(home, "locks"), session, worktree);
  if (!record.ok) return fail(deps, record.error);
  if (record.value === null) return fail(deps, "private staging is missing");
  const logger = new JsonlFileLogger(join(home, "devd.log"), deps.clock, {
    warnOnce: true,
  });
  let temporary: string | undefined;
  try {
    temporary = join(record.value.directory, `export-${crypto.randomUUID()}.bundle`);
    const bundle = temporary;
    const exported = await exportCodexStaging(
      worktree,
      record.value,
      bundle,
      { clock: deps.clock, logger },
      deps.env,
    );
    if (!exported.ok) return fail(deps, exported.error);
    const commit = exported.value;
    await rename(bundle, join(record.value.directory, `handoff-${commit}.bundle`));
    const published = await call(["hq", "codex-publish", card, commit, JSON.stringify(operation)], {
      timeoutMs: CODEX_PUBLICATION_TIMEOUT_MS,
    });
    if (!published.ok) return fail(deps, describeHqError(published.error));
    if ("full" in operation && published.value.exitCode === EXIT_RETRY) {
      return await retryCodexVerification(
        deps,
        card,
        operation,
        retryAfterRebase,
        commit,
        published.value.stdout,
        worktree,
        record.value,
        logger,
      );
    }
    deps.out(published.value.stdout);
    deps.err(published.value.stderr);
    return published.value.exitCode ?? EXIT_FAIL;
  } catch (cause) {
    return fail(deps, String(cause));
  } finally {
    if (temporary !== undefined) await rm(temporary, { force: true });
  }
}

async function retryCodexVerification(
  deps: CliDeps,
  card: string,
  operation: CodexVerifyInput,
  allowed: boolean,
  commit: string,
  response: string,
  worktree: string,
  staging: CodexStaging,
  logger: JsonlFileLogger,
): Promise<number> {
  if (!allowed) return fail(deps, "default branch moved again during verification");
  const plan = CodexRebasePlan.parse(JSON.parse(response));
  if (plan.head !== commit) return fail(deps, "rebase plan does not match the submitted revision");
  const rebased = await rebaseCodexStaging(
    worktree,
    staging,
    plan,
    { clock: deps.clock, logger },
    deps.env,
  );
  if (!rebased.ok) return fail(deps, rebased.error);
  deps.out("Rebased onto the updated default branch. Retrying verification.\n");
  return publishBeforeCodexGate(deps, card, operation, false);
}
