import type { RunOutput, RunRequest } from "../../src/core/run.ts";

const output = (stdout: string, exitCode = 0): RunOutput => ({
  pid: 1,
  exitCode,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

/**
 * The systemd side of a launched session for a runner test: active from its launch until the
 * exit keys or a stop reach it, as a real unit ends. A unit that never ends would hold the
 * runner's clean-exit wait for ever on a clock that does not move.
 */
export class StubUnit {
  #ended = false;

  answer(req: RunRequest): RunOutput {
    if (req.cmd === "systemd-run") this.#ended = false;
    if (req.cmd === "tmux" && req.args?.includes("send-keys")) this.#ended = true;
    if (req.cmd === "systemctl" && req.args?.[1] === "stop") this.#ended = true;
    if (req.cmd === "systemctl" && req.args?.[1] === "is-active" && this.#ended)
      return output("inactive\n", 3);
    if (req.cmd === "systemctl") return output("active\n");
    return output(req.cmd === "claude" ? "1.0.0\n" : "");
  }
}
