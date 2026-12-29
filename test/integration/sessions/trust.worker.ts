/**
 * One process that marks a worktree as trusted in Claude Code's config.
 * argv: <barrier dir> <index> <config path> <lock path> <worktree path>.
 * Between reading the config and writing it back it yields many event-loop turns, so
 * an update made without the lock would overwrite a peer's. Prints {"ok":bool}.
 */
import { systemClock } from "../../../src/core/clock.ts";
import { trustWorktree } from "../../../src/sessions/claude/trust.ts";
import { awaitStart, turn } from "../../helpers/race.ts";

const [barrierDir, index, configPath, lockPath, worktree] = Bun.argv.slice(2);
if (
  barrierDir === undefined ||
  index === undefined ||
  configPath === undefined ||
  lockPath === undefined ||
  worktree === undefined
) {
  console.error("usage: trust.worker.ts <barrier dir> <index> <config> <lock> <worktree>");
  process.exit(2);
}

/** The real clock, but a poll only yields the event loop: there is no sleep. */
const clock = { now: systemClock.now, timer: systemClock.timer, sleep: turn };

awaitStart(barrierDir, index);
const res = await trustWorktree(worktree, {
  configPath,
  lockPath,
  clock,
  beforeWrite: async () => {
    for (let i = 0; i < 200; i++) await turn();
  },
});
console.log(JSON.stringify({ ok: res.ok }));
