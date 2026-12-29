/**
 * The only place devd names systemctl. It builds the request and hands it to a runner,
 * so a test can see exactly what would run. It starts nothing itself.
 */

export type SystemctlRequest = { readonly cmd: string; readonly args: string[] };

/** Runs one request. Returns why it failed, or null when it succeeded. */
export type SystemctlRunner = (req: SystemctlRequest) => Promise<string | null>;

export type TimerAction =
  | "daemon-reload"
  | "enable"
  | "restart"
  | "disable"
  | "listen-enable"
  | "listen-restart"
  | "listen-disable";

export function systemctl(runner: SystemctlRunner, action: TimerAction): Promise<string | null> {
  switch (action) {
    case "daemon-reload":
      return runner({ cmd: "systemctl", args: ["--user", "daemon-reload"] });
    case "enable":
      return runner({
        cmd: "systemctl",
        args: ["--user", "enable", "--now", "devd-poll.timer", "devd-tick-check.timer"],
      });
    case "restart":
      return runner({
        cmd: "systemctl",
        args: ["--user", "restart", "devd-poll.timer", "devd-tick-check.timer"],
      });
    case "disable":
      return runner({
        cmd: "systemctl",
        args: ["--user", "disable", "--now", "devd-poll.timer", "devd-tick-check.timer"],
      });
    case "listen-enable":
      return runner({ cmd: "systemctl", args: ["--user", "enable", "devd-owner-listen.service"] });
    case "listen-restart":
      return runner({ cmd: "systemctl", args: ["--user", "restart", "devd-owner-listen.service"] });
    case "listen-disable":
      return runner({
        cmd: "systemctl",
        args: ["--user", "disable", "--now", "devd-owner-listen.service"],
      });
  }
}
