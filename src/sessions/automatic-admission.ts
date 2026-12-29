import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  standaloneInstall,
  startWithoutTl,
} from "../core/config.ts";
import { projectNamesRepo } from "../core/repositories.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import { probeRefOf } from "./ref.ts";
import type { SessionRunner } from "./runner.ts";

export type AutomaticAttempt = {
  readonly sessionId: string;
  readonly machine: string;
  readonly runtime: string;
  readonly handle: string;
  readonly startedAtMs: number;
  readonly attemptHash: string;
};
type AutomaticFill = {
  readonly project: string;
  /** True for the verifier of a landed card: it is not an automatic fill, so `auto_spawn` does not apply. */
  readonly verifier?: boolean;
  /** Only verifier starts can use another project's lead for the same repository. */
  readonly alternateLead?: { readonly project: string; readonly repo: string };
  /** The live TL the fill was admitted under; null when `start_without_tl` is on and no TL is needed. */
  readonly attempt: AutomaticAttempt | null;
  readonly remainingMs: () => number;
};
const fills = new AsyncLocalStorage<AutomaticFill>();

/** Internal in-process context: manual CLI flags and environment cannot enable this path. */
export const automaticFill = () => fills.getStore();
export const inAutomaticFill = <T>(fill: AutomaticFill, work: () => T): T => fills.run(fill, work);

const eligibleState = (status: string): boolean =>
  status === "running" || status === "waiting-in-hook";

function policyEnabled(config: Config, project: string, verifier: boolean): boolean {
  return (
    config.hq === undefined &&
    config.projects?.[project] !== undefined &&
    (verifier ||
      (config.tick?.auto_spawn === true && config.projects[project]?.tick?.auto_spawn !== false))
  );
}

/** The admission's read ends on cancellation, even if an injected observer never replies. */
async function liveDuring(
  signal: AbortSignal,
  observe: () => Promise<Result<boolean, unknown>>,
): Promise<boolean> {
  let aborted: (() => void) | undefined;
  const cancelled = new Promise<boolean>((resolve) => {
    aborted = () => resolve(false);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
  const observation = Promise.resolve()
    .then(async () => {
      if (signal.aborted) return false;
      const answer = await observe();
      return answer.ok && answer.value === true;
    })
    .catch(() => false);
  try {
    return await Promise.race([observation, cancelled]);
  } finally {
    if (aborted) signal.removeEventListener("abort", aborted);
  }
}

function alternateLeadServes(config: Config, fill: AutomaticFill): boolean {
  const { project, alternateLead } = fill;
  return (
    alternateLead === undefined ||
    (fill.verifier === true &&
      config.projects?.[project]?.connection ===
        config.projects?.[alternateLead.project]?.connection &&
      projectNamesRepo(config, project, alternateLead.repo) &&
      projectNamesRepo(config, alternateLead.project, alternateLead.repo))
  );
}

/**
 * True when a start needs a live team lead. An Engineer needs none when start_without_tl is on. A
 * verifier needs none on a standalone install, or when start_without_tl is on for its project.
 */
export function startNeedsLead(config: Config, project: string, verifier: boolean): boolean {
  return !startWithoutTl(config, project) && !(verifier && standaloneInstall(config));
}

function projectRefusal(config: Config, fill: AutomaticFill): string | null {
  if (!policyEnabled(config, fill.project, fill.verifier === true))
    return "automatic starts are disabled or the project is unavailable";
  // A fill with no lead attempt is valid only for a ready-card start of a project that allows it.
  if (fill.attempt === null && startNeedsLead(config, fill.project, fill.verifier === true))
    return "the start needs a live team lead and start_without_tl is off";
  return alternateLeadServes(config, fill)
    ? null
    : "the alternate team lead no longer serves the card's repository";
}

/** Called only while policy.lock and spawn.lock are held, before the remote reservation. */
export async function automaticPolicy(
  fill: AutomaticFill,
  env: Readonly<Record<string, string | undefined>>,
  store: Store,
  runnerOf: (machine: string) => SessionRunner | undefined,
  opts: { readonly signal: AbortSignal; readonly timeoutMs: number },
): Promise<Result<Config, string>> {
  const { attempt } = fill;
  const loaded = loadConfig(join(devdHome(env), "config.json"));
  if (!loaded.ok) return err(describeConfigError(loaded.error));
  const config = loaded.value;
  const refused = projectRefusal(config, fill);
  if (refused !== null) return err(refused);
  if (attempt === null) return ok(config);
  return leadPolicy(fill, attempt, config, env, store, runnerOf, opts);
}

/** The strict check of the live lead the fill was admitted under. */
async function leadPolicy(
  fill: AutomaticFill,
  attempt: AutomaticAttempt,
  config: Config,
  _env: Readonly<Record<string, string | undefined>>,
  store: Store,
  runnerOf: (machine: string) => SessionRunner | undefined,
  opts: { readonly signal: AbortSignal; readonly timeoutMs: number },
): Promise<Result<Config, string>> {
  const { project } = fill;
  const leadProject = fill.alternateLead?.project ?? project;
  const row = store.newestSessionNamed(`tl:${leadProject}`);
  if (
    row === null ||
    row.role !== "tl" ||
    row.project !== leadProject ||
    row.stopping_since !== null ||
    !eligibleState(row.status) ||
    (row.machine !== "hq" && config.machines?.[row.machine] === undefined)
  )
    return err("the newest team lead is not eligible");
  const ref = probeRefOf(row, store);
  if (
    row.session_id !== attempt.sessionId ||
    row.machine !== attempt.machine ||
    row.runtime !== attempt.runtime ||
    row.handle !== attempt.handle ||
    ref.startedAtMs !== attempt.startedAtMs ||
    ref.attemptHash !== attempt.attemptHash
  )
    return err("the team-lead attempt changed after the initial check");
  const runner = runnerOf(row.machine);
  if (!runner?.probeLive || ref.attemptHash === undefined || opts.signal.aborted)
    return err("strict team-lead evidence is unavailable");
  const probe = runner.probeLive.bind(runner);
  const live = await liveDuring(opts.signal, () => probe(ref, opts));
  if (opts.signal.aborted || !live) return err("strict team-lead evidence failed or expired");
  const fresh = store.newestSessionNamed(`tl:${leadProject}`);
  if (
    fresh === null ||
    fresh.session_id !== row.session_id ||
    fresh.role !== "tl" ||
    fresh.project !== leadProject ||
    fresh.machine !== row.machine ||
    fresh.stopping_since !== null ||
    fresh.status !== row.status ||
    fresh.runtime !== ref.runtime ||
    fresh.handle !== ref.handle ||
    (fresh.resumed_at ?? fresh.started_at) !== ref.startedAtMs ||
    store.sessionSecretHash(fresh.session_id) !== ref.attemptHash
  )
    return err("the team-lead attempt changed during its probe");
  return ok(config);
}
