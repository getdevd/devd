import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode } from "../../helpers/init-scheduler.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SECRET = "marker-secret-value-9f3";

function setup(interval = 90, path = "/opt/bin:/usr/bin") {
  const home = tempDir();
  const writeConfig = (seconds: number) => {
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ tick: { interval_seconds: seconds } }),
    );
  };
  writeConfig(interval);
  writeFileSync(join(home, ".devd", "poll.env"), `LINEAR_API_KEY=${SECRET}\n`);
  const requests: RunRequest[] = [];
  const state = { failBootstrap: false, failBootout: false };
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, PATH: path },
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
      probe: fakeProbe({ platform: "darwin" }),
      exec: async (req: RunRequest) => {
        requests.push(req);
        const bad =
          (state.failBootstrap && req.args?.[0] === "bootstrap") ||
          (state.failBootout && req.args?.[0] === "bootout");
        return ok({
          pid: 1,
          exitCode: bad ? 5 : 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: bad ? "Bootstrap failed" : "",
          truncated: false,
          durationMs: 1,
        });
      },
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  const dir = join(home, "Library", "LaunchAgents");
  const read = (f: string) => readFileSync(join(dir, f), "utf8");
  const calls = () => requests.map((r) => `${r.cmd} ${(r.args ?? []).slice(0, 1).join("")}`);
  return { home, dir, cli, requests, read, calls, state, writeConfig };
}

describe("launchd agents", () => {
  test("C1: install twice leaves two agents and bootout then bootstrap for each", async () => {
    const s = setup(90);
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
    expect(readdirSync(s.dir).sort()).toEqual(["devd.poll.plist", "devd.tick-check.plist"]);
    const poll = s.read("devd.poll.plist");
    expect(poll).toContain("<key>StartInterval</key>\n  <integer>90</integer>");
    expect(s.read("devd.tick-check.plist")).toContain("<integer>60</integer>");
    for (const f of ["devd.poll.plist", "devd.tick-check.plist"]) {
      expect(s.read(f)).toContain("<key>RunAtLoad</key>\n  <true/>");
      expect(s.read(f)).not.toContain(SECRET);
    }
    expect(poll).toContain("<string>/opt/bin/devd</string>\n    <string>poll</string>");
    expect(s.read("devd.tick-check.plist")).toContain("<string>--check-tick</string>");
    expect(s.calls().slice(0, 4)).toEqual([
      "launchctl bootout",
      "launchctl bootstrap",
      "launchctl bootout",
      "launchctl bootstrap",
    ]);
    expect(s.requests[0]?.args?.[1]).toMatch(/^gui\/\d+\/devd\.poll$/);
    expect(existsSync(join(s.home, ".config", "systemd"))).toBe(false);
  });

  test("C1: a failed bootstrap exits 1", async () => {
    const s = setup();
    s.state.failBootstrap = true;
    const res = await s.cli(["poll", "--install"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("Bootstrap failed");
  });

  test("a PATH with a space still installs, escaped in the plist", async () => {
    const s = setup(90, "/Users/a b/bin:/opt/a&b:/usr/bin");
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
    expect(s.read("devd.poll.plist")).toContain("/Users/a b/bin:/opt/a&amp;b:/usr/bin");
  });

  test("C2: a bootout that fails for another reason keeps the plists and exits 1", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    s.state.failBootout = true;
    const res = await s.cli(["poll", "--uninstall"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("Bootstrap failed");
    expect(readdirSync(s.dir).sort()).toEqual(["devd.poll.plist", "devd.tick-check.plist"]);
  });

  test("C1: a changed interval is written before its bootstrap", async () => {
    const s = setup(90);
    await s.cli(["poll", "--install"]);
    s.writeConfig(120);
    s.requests.length = 0;
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
    expect(readdirSync(s.dir)).toHaveLength(2);
    const poll = s.read("devd.poll.plist");
    expect(poll).toContain("<integer>120</integer>");
    expect(poll).not.toContain("<integer>90</integer>");
    expect(s.calls()[1]).toBe("launchctl bootstrap");
  });

  test("C2: uninstall boots out both labels and removes both plists", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    s.requests.length = 0;
    expect((await s.cli(["poll", "--uninstall"])).code).toBe(0);
    expect(s.requests.map((r) => r.args?.[1]?.replace(/^gui\/\d+\//, ""))).toEqual([
      "devd.poll",
      "devd.tick-check",
    ]);
    expect(s.calls()).toEqual(["launchctl bootout", "launchctl bootout"]);
    expect(readdirSync(s.dir)).toEqual([]);
  });

  test("C3: init on darwin writes both plists and asks no linger question", async () => {
    const home = tempDir();
    acceptBypassMode(home);
    mkdirSync(join(home, ".devd"), { recursive: true });
    let out = "";
    const prompts: string[] = [];
    const base = depsFor(
      { home, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin", USER: "tester" } },
      (t) => {
        out += t;
      },
      () => {},
    );
    const deps: CliDeps = {
      ...base,
      which: () => "/opt/bin/devd",
      probe: fakeProbe({ platform: "darwin" }),
      exec: async () =>
        ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 1,
        }),
      initLingerIo: {
        isTTY: () => true,
        confirm: async (q) => {
          prompts.push(q);
          return true;
        },
      },
      initRunner: {
        os: "darwin",
        has: () => true,
        claudeLoggedIn: async () => true,
        run: async () => ({ code: 0, stdout: '{"permissions":{"push":true}}' }),
      },
      initKeyIo: { prompt: async () => "", read: async () => null },
      initLinearIo: {
        ask: async () => "",
        api: () => {
          throw new Error("no Linear call in this test");
        },
      },
    };
    const mod = await import("../../../src/cli/init.ts").catch(() => null);
    expect(mod?.initCommand).toBeDefined();
    expect(await (mod?.initCommand ?? (async () => -1))([], deps)).toBe(0);
    const agents = join(home, "Library", "LaunchAgents");
    expect(existsSync(agents)).toBe(true);
    expect(readdirSync(agents).sort()).toEqual(["devd.poll.plist", "devd.tick-check.plist"]);
    expect(prompts).toEqual([]);
    expect(out).not.toContain("scheduler: skipped");
  });

  test("agent time limit: both plists hold 180 after the env file and before devd", async () => {
    const s = setup();
    expect((await s.cli(["poll", "--install"])).code).toBe(0);
    const agents: [string, string[]][] = [
      ["devd.poll.plist", ["poll"]],
      ["devd.tick-check.plist", ["poll", "--check-tick"]],
    ];
    for (const [file, rest] of agents) {
      const argv = [...s.read(file).matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
      const at = argv.indexOf("devd-agent");
      expect(argv.slice(at + 1, at + 4 + rest.length)).toEqual([
        join(s.home, ".devd", "poll.env"),
        "180",
        "/opt/bin/devd",
        ...rest,
      ]);
    }
  });

  test("agent time limit: the shell sends TERM, then KILL, and keeps the exit code", async () => {
    const s = setup();
    await s.cli(["poll", "--install"]);
    const loader = [...s.read("devd.poll.plist").matchAll(/<string>([^<]*)<\/string>/g)].map((m) =>
      m[1]?.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"),
    )[3];
    expect(loader).toContain("kill -TERM");
    expect(loader).toContain("kill -KILL");
    expect(loader).toContain('exit "$code"');
    // A name in the env file, such as `limit`, must not change the limit or the command.
    expect(loader?.indexOf("limit=$2") ?? 0).toBeGreaterThan(loader?.indexOf("done < ") ?? 99);
  });
});
