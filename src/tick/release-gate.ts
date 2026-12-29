import { LATEST_SCHEMA_VERSION } from "../core/store.ts";
import { isSyncVersion } from "../machines/sync.ts";
import { releasePolicyOf } from "../sessions/roles.ts";
import { type FlagWritten, recordError, recordFlag, type TickCtx } from "./pass.ts";
import { wantedRelease } from "./release.ts";
import {
  GATE_PASSES,
  type GateState,
  gateState,
  judge,
  pinBackOf,
  type Window,
  windowOf,
} from "./release-state.ts";

/** Errors in `(lo, hi]` by event id. */
const errorsIn = (ctx: Pick<TickCtx, "store">, lo: number, hi: number): number =>
  ctx.store.eventsOfKind({ after: lo }, "tick.error").filter((e) => e.id <= hi).length;

/**
 * The two windows of a span that began at event `from`: the passes just before it, and the
 * first GATE_PASSES passes after it. Null while the passes after it are fewer than that.
 * A pass is one `tick.run`; its errors are the `tick.error`s written after the pass before it.
 */
function windowsOf(
  ctx: Pick<TickCtx, "store">,
  from: number,
): { before: Window; after: Window } | null {
  const after = ctx.store.eventsOfKind({ after: from }, "tick.run").slice(0, GATE_PASSES);
  const last = after.at(-1);
  if (after.length < GATE_PASSES || last === undefined) return null;
  // The newest passes before the install, newest first; one more marks where the window starts.
  const prior = ctx.store
    .eventsOfKind("tick.run")
    .filter((e) => e.id < from)
    .slice(-(GATE_PASSES + 1))
    .reverse()
    .map((e) => e.id);
  const edge = prior[0] ?? 0;
  const beforePasses = Math.min(prior.length, GATE_PASSES);
  const start = prior.length > GATE_PASSES ? (prior[GATE_PASSES] ?? 0) : 0;
  return {
    before: windowOf(beforePasses, errorsIn(ctx, start, edge)),
    after: windowOf(GATE_PASSES, errorsIn(ctx, edge, last.id)),
  };
}

/**
 * The verdict and both windows for one install at event `from`, judged on its own; null while
 * the passes before or after it are fewer than GATE_PASSES.
 * @public The HQ replay script judges each recorded install through it.
 */
export function judgeInstall(
  ctx: Pick<TickCtx, "store">,
  from: number,
): { verdict: "accept" | "reject"; before: Window; after: Window } | null {
  const w = windowsOf(ctx, from);
  if (w === null || w.before.passes < GATE_PASSES) return null;
  return { verdict: judge(w.before, w.after), ...w };
}

/** Writes the install record of the HQ version on its first pass; the first ever is accepted. */
function recordInstall(ctx: TickCtx, state: GateState): void {
  if (state.schemas.has(ctx.version)) return;
  ctx.store.appendEvent("release.installed", {
    version: ctx.version,
    schema: LATEST_SCHEMA_VERSION,
    ...(state.started ? {} : { accepted: true }),
  });
}

/** Judges a span that holds GATE_PASSES passes after its first install and writes the verdict. */
function decide(ctx: TickCtx, state: GateState): void {
  const first = state.span[0];
  if (first === undefined) return;
  const w = windowsOf(ctx, first.id);
  if (w === null || w.before.passes < GATE_PASSES) return;
  const versions = state.span.flatMap((e) =>
    typeof e.data.version === "string" ? [e.data.version] : [],
  );
  const newest = versions.at(-1);
  if (newest === undefined) return;
  const verdict = judge(w.before, w.after);
  ctx.store.appendEvent("release.gate", {
    version: newest,
    span: versions,
    verdict,
    before: w.before,
    after: w.after,
    schemas: Object.fromEntries(versions.map((v) => [v, state.schemas.get(v) ?? null])),
  });
  // The second rejected span in a row pauses auto-update; the pin-back still goes ahead.
  if (verdict === "reject" && state.rejects + 1 >= 2)
    ctx.store.appendEvent("release.gate", { version: newest, span: versions, verdict: "paused" });
}

/**
 * Rule: judges each installed release by the tick errors per 100 passes in the 100 passes after
 * the install against the 100 before it. A reject makes the span's versions rejected, which
 * `syncRelease` then pins back to the newest accepted release; two rejects in a row pause it.
 * One flag names a pin-back that the store schema forbids, and one the pause.
 */
export async function releaseGate(
  ctx: TickCtx,
  project: string,
  flags: FlagWritten[],
): Promise<void> {
  const repo = ctx.config.projects?.[project]?.repo;
  if (ctx.config.tick?.release_project !== project) return;
  if (repo !== undefined && releasePolicyOf(repo).mode === "merge") return;
  if (!isSyncVersion(ctx.version)) return;
  try {
    recordInstall(ctx, gateState(ctx.store));
    decide(ctx, gateState(ctx.store));
  } catch (e) {
    recordError(ctx, project, project, "record", e);
    return;
  }
  const state = gateState(ctx.store);
  const flag = (key: string, text: string) => {
    const f = recordFlag(ctx, project, { card: project, key, text });
    if (f !== null) flags.push(f);
  };
  if (state.paused)
    flag(
      `release-gate:paused:${state.pausedId}`,
      `release gate: auto-update is paused after 2 rejected releases in a row (${[...state.rejected].join(", ")}); run devd machine sync <version> by hand to end it`,
    );
  const target =
    repo === undefined ? null : wantedRelease(ctx, repo, state, state.rejected.has(ctx.version));
  if (target === null) return;
  const pin = pinBackOf(state, ctx.version, target.version);
  if (pin.kind === "blocked")
    flag(
      `release-gate:schema:${pin.from}:${pin.to}`,
      `release gate: ${pin.from} is rejected but is not pinned back to ${pin.to}: store schema ${pin.fromSchema ?? "unrecorded"} against ${pin.toSchema ?? "unrecorded"}; an older devd cannot open a newer store`,
    );
}
