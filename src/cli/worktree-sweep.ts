import { randomUUID } from "node:crypto";
import { processAlive, selfProc } from "../poll/retro-solve-claim.ts";
import {
  newestSweepToken,
  runningSweep,
  SWEEP_ENDED,
  SWEEP_STARTED,
} from "../poll/worktree-sweep-start.ts";
import { refreshSessions } from "../sessions/lifecycle.ts";
import { removeLandedWorktrees } from "../sessions/worktrees.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { openSessionDeps } from "./sessions.ts";

const SWEEP_USAGE = `usage: devd worktree sweep --once [--run <token>]
  Removes the worktree and branch of each landed card whose Engineer is gone and whose worktree
  holds no unsaved work, on HQ and its workers. devd poll starts it once an hour. It stores one
  event with the removed cards and the warnings.
`;

/** `devd worktree sweep --once`: one clean-up of landed worktrees, on HQ only. */
export async function worktreeSweepCommand(args: readonly string[], deps: CliDeps) {
  const given = args.length === 3 && args[1] === "--run" ? args[2] : undefined;
  if (args[0] !== "--once" || (args.length !== 1 && given === undefined)) {
    deps.err(SWEEP_USAGE);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "worktree sweep");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened.value;
  try {
    // The sweep reads the card state from the tracker cache, which a worker does not keep.
    if (opened.value.config?.hq !== undefined) {
      deps.err("devd worktree sweep: only HQ runs it\n");
      return EXIT_USAGE;
    }
    // One sweep at a time. The claim is one write transaction. A run started by the poll holds
    // the reservation that the poll wrote: it must still be the newest, or another run has
    // taken its place and this one stops. Each run then records its own process, whatever
    // became of the poll that started it.
    const token = given ?? randomUUID();
    const claimed = store.atomicallyNow(() => {
      const other = runningSweep(store, processAlive);
      if (other !== null && other !== token) return false;
      if (given !== undefined && newestSweepToken(store) !== given) return false;
      const me = selfProc();
      store.appendEvent(SWEEP_STARTED, { token, pid: me.pid, started: me.started });
      return true;
    });
    if (!claimed) {
      deps.err("devd worktree sweep: another sweep is running\n");
      return EXIT_FAIL;
    }
    const res = await refreshSessions(opened.value, deps.env, { skipFinalUsage: true });
    if (!res.ok) {
      store.appendEvent(SWEEP_ENDED, { token, removed: [], warnings: [`session refresh failed`] });
      deps.err("devd worktree sweep: the session refresh failed\n");
      return EXIT_FAIL;
    }
    const landed = await removeLandedWorktrees({
      ...opened.value,
      transport: opened.value.transport,
      answered: res.value.answered ?? [],
      local: { runner: opened.value.runner, env: deps.env, logger: opened.value.logger },
    });
    const warnings = [...res.value.warnings, ...landed.warnings];
    store.appendEvent(SWEEP_ENDED, { token, removed: landed.removed, warnings });
    for (const card of landed.removed)
      deps.err(`devd worktree sweep: removed the worktree and branch of landed card ${card}\n`);
    for (const w of warnings) deps.err(`devd worktree sweep: warning: ${w}\n`);
    return EXIT_OK;
  } finally {
    store.close();
  }
}
