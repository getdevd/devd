import { watchPushed } from "../ship/ci-failure.ts";
import { recordErrorOnce, type TickCtx } from "./pass.ts";

/**
 * Rule: reads the GitHub CI results of each commit a ship of this project pushed, in the
 * project's repo and each named repo, and sends a failed result to the Engineer who shipped it.
 */
export async function ciFailures(ctx: TickCtx, project: string): Promise<void> {
  const read = ctx.seams.ciResults;
  const configured = ctx.config.projects?.[project];
  if (read === undefined || configured === undefined) return;
  const named = Object.values(configured.repos ?? {}).map((r) => r.path);
  await watchPushed(ctx.store, {
    repos: [configured.repo, ...named],
    now: ctx.life.clock.now(),
    read,
    ...(ctx.seams.ciLog === undefined ? {} : { log: ctx.seams.ciLog }),
    onError: (pushed, cause) => recordErrorOnce(ctx, project, pushed.card, "ci", cause),
  });
}
