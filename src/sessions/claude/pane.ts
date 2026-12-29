export { tmuxName } from "../linux-launch.ts";

/** The format `tmux display-message` prints for a session's pane: its last output and its process. */
export const PANE_FORMAT = "#{window_activity} #{pane_pid}";

/** What `PANE_FORMAT` printed: seconds since the epoch of the last output, and the pane's pid. */
export function parsePane(stdout: string): { activityS: number; panePid: number } | null {
  const m = /^(\d+) (\d+)$/.exec(stdout.trim());
  return m === null ? null : { activityS: Number(m[1]), panePid: Number(m[2]) };
}

/** Columns of the process list `toolRunning` reads: `ps -eo pid=,ppid=,pgid=,tpgid=,stat=,comm=`. */
export const PS_ARGS = ["-eo", "pid=,ppid=,pgid=,tpgid=,stat=,comm="];

/**
 * The Codex CLI's own long-lived helper. It is a child of the CLI in a group of its own, like a
 * tool, but it runs for the whole session, so it is never a tool.
 */
const CLI_HELPER = "codex-code-mode";

type Proc = {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** The foreground group of the process's tty; -1 when it has none. */
  readonly tpgid: number;
  readonly stat: string;
  /** The command name; empty when the list has no such column. */
  readonly comm: string;
};

function parseProcs(psOutput: string): Proc[] {
  const procs: Proc[] = [];
  for (const line of psOutput.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)(?:\s+(.*?))?\s*$/.exec(line);
    if (m !== null)
      procs.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        pgid: Number(m[3]),
        tpgid: Number(m[4]),
        stat: m[5] ?? "",
        comm: m[6] ?? "",
      });
  }
  return procs;
}

const alive = (p: Proc): boolean => !p.stat.startsWith("Z");

/**
 * Whether a tool is running under a session's CLI, from a process list. The CLI is the
 * pane's process. A tool is either of two things:
 *
 * - a live process in the foreground group of the pane's tty when that group is not the
 *   CLI's own: a shell pane runs a foreground job in a group of its own;
 * - a live child of the CLI in a process group of its own. Claude Code's Bash tool starts
 *   each command in a shell that has a session and group of its own and no tty, so the
 *   tty alone never shows it. A reading on a live session showed this.
 *
 * The CLI's long-lived helpers (MCP servers) share the CLI's group with their children, so
 * none of them is a tool. A tool that shares the CLI's group looks the same as such a
 * helper, and reads as no tool. A tool that crashed leaves no child: its process is gone
 * or was handed to init. Null when the list does not hold the pane's process.
 */
export function toolRunning(
  psOutput: string,
  panePid: number,
  runner: "claude" | "codex" = "claude",
): boolean | null {
  const procs = parseProcs(psOutput);
  const cli = procs.find((p) => p.pid === panePid);
  if (cli === undefined) return null;
  const foreground = (p: Proc) => cli.tpgid > 0 && p.pgid === cli.tpgid && p.pgid !== cli.pgid;
  const ownGroup = (p: Proc) => p.ppid === cli.pid && p.pgid !== cli.pgid;
  // Only a Codex session's own CLI has this helper; under any other CLI the name proves nothing.
  const helper = (p: Proc) =>
    runner === "codex" && cli.comm === "codex" && p.ppid === cli.pid && p.comm === CLI_HELPER;
  return procs.some((p) => alive(p) && !helper(p) && (foreground(p) || ownGroup(p)));
}

/** The format `tmux display-message` prints for the end of a pane: dead flag, exit status, history, cursor row and column. */
export const PANE_END_FORMAT =
  "#{pane_dead}|#{pane_dead_status}|#{history_size}|#{cursor_y}|#{cursor_x}";

/** What `PANE_END_FORMAT` printed. `rows` is the screen rows that hold output: those above the cursor row. */
export function parsePaneEnd(
  stdout: string,
): { dead: boolean; code: number | null; history: number; rows: number } | null {
  const m = /^([01])\|(\d*)\|(\d+)\|(\d+)\|(\d+)$/.exec(stdout.replace(/\r?\n$/, ""));
  if (m === null) return null;
  return {
    dead: m[1] === "1",
    code: m[2] === "" ? null : Number(m[2]),
    history: Number(m[3]),
    rows: Number(m[4]) + (Number(m[5]) > 0 ? 1 : 0),
  };
}

/** The output lines of a capture that ends at the cursor row: without tmux's dead-pane notice, the last `lines`. */
export function endedLines(capture: string, dead: boolean, lines: number): string[] {
  const out = capture.split(/\r?\n/);
  if (out.at(-1) === "") out.pop();
  if (dead && /^Pane is dead \(/.test(out.at(-1) ?? "")) out.pop();
  return out.slice(-lines);
}
