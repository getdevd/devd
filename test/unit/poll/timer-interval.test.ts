import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A HOME with an optional config; `devd` runs with a fake systemctl that records each request. */
function world(config?: object, role?: string) {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd, { recursive: true });
  const file = join(devd, "config.json");
  if (config !== undefined) writeFileSync(file, JSON.stringify(config));
  const requests: RunRequest[] = [];
  // A model of the user service manager: a unit file takes effect on the active timer only
  // when daemon-reload has loaded it and a start or restart has rearmed the timer.
  const manager: { loaded: number | null; active: number | null } = { loaded: null, active: null };
  const timerFile = join(home, ".config", "systemd", "user", "devd-poll.timer");
  const fileInterval = () =>
    Number(/OnUnitActiveSec=(\d+)/.exec(readFileSync(timerFile, "utf8"))?.[1]);
  const step = (verb: string | undefined) => {
    if (verb === "daemon-reload") manager.loaded = fileInterval();
    else if (verb === "restart" || (verb === "enable" && manager.active === null))
      manager.active = manager.loaded;
  };
  const env: Record<string, string> = { HOME: home, PATH: "/opt/bin:/usr/bin" };
  if (role !== undefined) env.DEVD_ROLE = role;
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env,
      cwd: "/nonexistent",
      out: (t: string) => {
        out += t;
      },
      err: (t: string) => {
        err += t;
      },
      which: () => "/opt/bin/devd",
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      probe: fakeProbe({ platform: "linux" }),
      exec: async (req: RunRequest) => {
        requests.push(req);
        step(req.args?.[1]);
        return ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 1,
        });
      },
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const timer = () =>
    readFileSync(join(home, ".config", "systemd", "user", "devd-poll.timer"), "utf8");
  /** Starts a timer that already runs at `seconds`, as an earlier install left it. */
  const arm = (seconds: number) => {
    manager.loaded = seconds;
    manager.active = seconds;
  };
  return { file, cli, timer, requests, arm, effective: () => manager.active };
}

describe("poll timer interval", () => {
  test("the timer holds tick.interval_seconds", async () => {
    const w = world({ tick: { interval_seconds: 600 } });
    expect((await w.cli(["poll", "--install"])).code).toBe(0);
    expect(w.timer()).toContain("OnUnitActiveSec=600\n");
    expect(w.timer()).toContain("every 600 s");
  });

  test("an unset key gives 60 s", async () => {
    const w = world({});
    await w.cli(["poll", "--install"]);
    expect(w.timer()).toContain("OnUnitActiveSec=60\n");
  });

  test("a rerun moves an existing timer and keeps the other settings", async () => {
    const timerText = (seconds: number) =>
      `[Unit]\nDescription=Run devd poll every ${seconds} s\n\n[Timer]\nOnBootSec=60\nOnUnitActiveSec=${seconds}\nAccuracySec=1s\nUnit=devd-poll.service\n\n[Install]\nWantedBy=timers.target\n`;
    const w = world({});
    await w.cli(["poll", "--install"]);
    expect(w.timer()).toBe(timerText(60));
    writeFileSync(w.file, JSON.stringify({ tick: { interval_seconds: 600 } }));
    await w.cli(["poll", "--install"]);
    expect(w.timer()).toBe(timerText(600));
  });

  test("install reloads, enables and then restarts the timer so it takes the new schedule", async () => {
    const w = world({
      tick: { interval_seconds: 600 },
      owner_push: { transport_url: "http://owner.test" },
    });
    await w.cli(["poll", "--install"]);
    expect(w.requests.map((r) => r.args)).toEqual([
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "devd-poll.timer", "devd-tick-check.timer"],
      ["--user", "restart", "devd-poll.timer", "devd-tick-check.timer"],
      ["--user", "enable", "devd-owner-listen.service"],
      ["--user", "restart", "devd-owner-listen.service"],
    ]);
  });

  test("a reinstall over an active 60 s timer makes the active interval 600 s", async () => {
    const w = world({ tick: { interval_seconds: 600 } });
    await w.cli(["poll", "--install"]);
    w.arm(60);
    expect(w.effective()).toBe(60);
    expect((await w.cli(["poll", "--install"])).code).toBe(0);
    expect(w.effective()).toBe(600);
  });

  test("an invalid config installs at 60 s and warns once", async () => {
    const w = world({ tick: { interval_seconds: 0 } });
    const r = await w.cli(["poll", "--install"]);
    expect(r.code).toBe(0);
    expect(r.err.match(/config not read/g)).toHaveLength(1);
    expect(w.timer()).toContain("OnUnitActiveSec=60\n");
  });
});

describe("devd config set tick.interval_seconds", () => {
  test("accepts a positive integer", async () => {
    const w = world({}, "tl");
    const r = await w.cli(["config", "set", "tick.interval_seconds", "600"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(w.file, "utf8")).tick.interval_seconds).toBe(600);
  });

  test("rejects zero, negative and non-integer values and keeps the file", async () => {
    const w = world({}, "tl");
    const before = readFileSync(w.file, "utf8");
    for (const bad of ["0", "-5", "1.5", "abc"]) {
      const r = await w.cli(["config", "set", "tick.interval_seconds", bad]);
      expect(r.code).not.toBe(0);
    }
    expect(readFileSync(w.file, "utf8")).toBe(before);
  });
});
