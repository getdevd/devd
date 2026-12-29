import { describe, expect, test } from "bun:test";
import { type SystemctlRequest, systemctl, type TimerAction } from "../../../src/poll/systemctl.ts";

describe("systemctl", () => {
  test("each action hands the runner exactly its argument list", async () => {
    const seen: SystemctlRequest[] = [];
    const runner = async (req: SystemctlRequest) => {
      seen.push(req);
      return null;
    };
    const actions: TimerAction[] = ["daemon-reload", "enable", "restart", "disable"];
    for (const a of actions) expect(await systemctl(runner, a)).toBeNull();
    expect(seen.map((r) => [r.cmd, r.args])).toEqual([
      ["systemctl", ["--user", "daemon-reload"]],
      ["systemctl", ["--user", "enable", "--now", "devd-poll.timer", "devd-tick-check.timer"]],
      ["systemctl", ["--user", "restart", "devd-poll.timer", "devd-tick-check.timer"]],
      ["systemctl", ["--user", "disable", "--now", "devd-poll.timer", "devd-tick-check.timer"]],
    ]);
  });

  test("it returns the runner's failure text", async () => {
    expect(await systemctl(async () => "boom", "enable")).toBe("boom");
  });
});
