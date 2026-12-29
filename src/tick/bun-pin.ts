import type { MachineDeps, VersionProbe } from "../sessions/machine.ts";
import { bunFailures } from "../sessions/preflight.ts";
import type { TickCtx } from "./pass.ts";
import { tellEm } from "./tell-em.ts";

const KINDS = "tick.bun-pin";

/** The HQ Bun probe of this pass, read once and shared by every project. */
const probes = new WeakMap<TickCtx, Promise<VersionProbe>>();

/**
 * Rule: tells the EM once when the `.bun-version` pin of a project differs from the Bun on
 * HQ, with the fix command. It only warns: it installs nothing. It runs the pin check that a
 * spawn runs. A `tick.bun-pin` event holds the project, the failure text (which names the pin
 * and the seen version) and a state (`told` after a delivered tell, `cleared` when the
 * versions match again). The same failure as the newest `told` event sends nothing, so a new
 * pair, or a pair that cleared and came back, tells again and a failed tell retries. A probe
 * that throws or finds no Bun sends nothing and leaves the stored pair as it was.
 */
export async function bunPin(ctx: TickCtx, project: string): Promise<void> {
  const machine = ctx.machine;
  const repo = ctx.config.projects?.[project]?.repo;
  if (machine === undefined || repo === undefined) return;
  let seen: string | null = null;
  const deps: MachineDeps = {
    ...machine,
    probe: {
      ...machine.probe,
      bunVersion: async (env, d) => {
        let p = probes.get(ctx);
        if (p === undefined) {
          p = machine.probe.bunVersion(env, d);
          probes.set(ctx, p);
        }
        const res = await p;
        seen = res.exitCode === 0 ? res.output.trim() : null;
        return res;
      },
    },
  };
  let failures: Awaited<ReturnType<typeof bunFailures>>;
  try {
    failures = await bunFailures(repo, deps);
  } catch {
    return;
  }
  // An empty result also means the check could not run; only a seen version clears the pair.
  if (seen === null) return;
  const newest = ctx.store.eventWhere(KINDS, { project }, "newest");
  const failure = failures[0];
  if (failure === undefined) {
    if (newest?.data.state === "told") ctx.store.appendEvent(KINDS, { project, state: "cleared" });
    return;
  }
  if (newest?.data.state === "told" && newest.data.detail === failure.detail) return;
  const line = `${failure.detail}; on HQ run: ${failure.fix}`;
  if (await tellEm(ctx, project, "bun-pin", line, "bun-pin-drift"))
    ctx.store.appendEvent(KINDS, { project, state: "told", detail: failure.detail });
}
