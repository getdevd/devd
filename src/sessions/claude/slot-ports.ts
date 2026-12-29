import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import { run } from "../../core/run.ts";
import { hostSlotLock, pidAlive, type SlotPorts } from "../../core/slot-ports.ts";
import { unitName } from "./launch.ts";

const PROBE_TIMEOUT_MS = 10_000;

/** A pid printed alone on a line; null for anything else, and for 0 (no process). */
function positivePid(text: string): number | null {
  const t = text.trim();
  return /^\d+$/.test(t) && Number(t) > 0 ? Number(t) : null;
}

/**
 * The real host for the box slot ledger. The probes ask tmux: whether the default socket
 * has a session of a name (the old queue system's sessions live there), and the pid of
 * the server on a devd session's own socket `devd-<session id>`.
 */
export function hostSlotPorts(opts: {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Starts the probe processes; tests inject one that records each probe and fails it. */
  readonly exec?: typeof run;
  /** Default: this machine's platform. */
  readonly platform?: string;
}): SlotPorts {
  const { clock, logger } = opts;
  const exec = opts.exec ?? run;
  const tmux = (args: string[], purpose: string) =>
    exec({ cmd: "tmux", args, purpose, timeoutMs: PROBE_TIMEOUT_MS }, { clock, logger });
  return {
    lock: hostSlotLock(opts),
    pidAlive,
    async tmuxHasSession(name) {
      const res = await tmux(["has-session", "-t", name], "box slots: tmux has-session");
      return res.ok && res.value.exitCode === 0;
    },
    async serverPid(sessionId) {
      const res = await tmux(
        ["-L", `devd-${sessionId}`, "display-message", "-p", "#{pid}"],
        "box slots: read the tmux server pid",
      );
      const direct = res.ok && res.value.exitCode === 0 ? positivePid(res.value.stdout) : null;
      if (direct !== null) return direct;
      // On darwin there is no unit: a failed display-message gives null.
      if ((opts.platform ?? process.platform) === "darwin") return null;
      // The unit is Type=forking around tmux, so its main process is the tmux server.
      const unit = await exec(
        {
          cmd: "systemctl",
          args: ["--user", "show", "-p", "MainPID", "--value", unitName(sessionId)],
          purpose: "box slots: read the session unit's main pid",
          timeoutMs: PROBE_TIMEOUT_MS,
        },
        { clock, logger },
      );
      return unit.ok && unit.value.exitCode === 0 ? positivePid(unit.value.stdout) : null;
    },
  };
}
