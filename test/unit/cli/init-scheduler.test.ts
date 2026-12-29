import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode } from "../../helpers/init-scheduler.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A fake systemctl that records each call and fails the one whose args hold `failOn`. */
function fakeExec(requests: RunRequest[], failOn: string | null): CliDeps["exec"] {
  return async (req: RunRequest) => {
    requests.push(req);
    const bad = failOn !== null && (req.args ?? []).includes(failOn);
    return ok({
      pid: 1,
      exitCode: bad ? 1 : 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: bad ? "boom" : "",
      truncated: false,
      durationMs: 1,
    });
  };
}

function setup(
  opts: {
    os?: "linux" | "darwin";
    tty?: boolean;
    yes?: boolean;
    failOn?: string;
    lingerCode?: number;
  } = {},
) {
  const home = tempDir();
  acceptBypassMode(home);
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ tick: { interval_seconds: 90 } }),
  );
  const requests: RunRequest[] = [];
  const runs: string[] = [];
  const prompts: string[] = [];
  const runner: InitRunner = {
    os: opts.os ?? "linux",
    has: () => true,
    claudeLoggedIn: async () => true,
    run: async (argv) => {
      runs.push(argv.join(" "));
      if (argv[0] === "loginctl") {
        return { code: opts.lingerCode ?? 0, stdout: "", stderr: "Access denied by polkit" };
      }
      return { code: 0, stdout: '{"permissions":{"push":true}}' };
    },
  };
  let out = "";
  let err = "";
  const base = depsFor(
    { home, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin", USER: "tester" } },
    (t) => (out += t),
    (t) => (err += t),
  );
  const deps: CliDeps = {
    ...base,
    which: () => "/opt/bin/devd",
    probe: fakeProbe({ platform: opts.os ?? "linux" }),
    exec: fakeExec(requests, opts.failOn ?? null),
    initLingerIo: {
      isTTY: () => opts.tty ?? true,
      confirm: async (q) => {
        prompts.push(q);
        return opts.yes ?? false;
      },
    },
    initRunner: runner,
    initKeyIo: { prompt: async () => "", read: async () => null },
    initLinearIo: {
      ask: async () => "",
      api: () => {
        throw new Error("no Linear call in this test");
      },
    },
  };
  const go = async () => {
    const mod = await import("../../../src/cli/init.ts").catch(() => null);
    expect(mod?.initCommand).toBeDefined();
    return (mod?.initCommand ?? (async () => -1))([], deps);
  };
  const unitDir = join(home, ".config", "systemd", "user");
  return { go, requests, runs, prompts, out: () => out, err: () => err, unitDir };
}

const lingerRuns = (runs: string[]) => runs.filter((r) => r.startsWith("loginctl"));

test("init enables the timer and writes a unit that runs devd poll at the configured interval", async () => {
  const w = setup();
  expect(await w.go()).toBe(0);
  expect(existsSync(join(w.unitDir, "devd-poll.timer"))).toBe(true);
  expect(w.requests.some((r) => (r.args ?? []).includes("enable"))).toBe(true);
  expect(readFileSync(join(w.unitDir, "devd-poll.timer"), "utf8")).toContain("OnUnitActiveSec=90");
  expect(readFileSync(join(w.unitDir, "devd-poll.service"), "utf8")).toContain(
    "ExecStart=/opt/bin/devd poll\n",
  );
});

test("init run twice leaves one timer and one service with the same text", async () => {
  const w = setup();
  expect(await w.go()).toBe(0);
  expect(existsSync(join(w.unitDir, "devd-poll.timer"))).toBe(true);
  const first = readFileSync(join(w.unitDir, "devd-poll.timer"), "utf8");
  const service = readFileSync(join(w.unitDir, "devd-poll.service"), "utf8");
  expect(await w.go()).toBe(0);
  expect(readFileSync(join(w.unitDir, "devd-poll.timer"), "utf8")).toBe(first);
  expect(readFileSync(join(w.unitDir, "devd-poll.service"), "utf8")).toBe(service);
  expect(readdirSync(w.unitDir).filter((f) => /^devd-poll\.(timer|service)$/.test(f))).toHaveLength(
    2,
  );
});

test("a yes at the linger prompt runs enable-linger once", async () => {
  const w = setup({ yes: true });
  expect(await w.go()).toBe(0);
  expect(lingerRuns(w.runs)).toEqual(["loginctl enable-linger tester"]);
  expect(w.out()).not.toContain("stops when you log out");
});

test("a no, or no TTY, runs nothing and says the timer stops at logout", async () => {
  for (const o of [{ yes: false }, { tty: false, yes: true }]) {
    const w = setup(o);
    expect(await w.go()).toBe(0);
    expect(lingerRuns(w.runs)).toEqual([]);
    expect(
      w
        .out()
        .split("\n")
        .filter((l) => l.includes("stops when you log out")),
    ).toHaveLength(1);
  }
});

test("a failed linger command prints its error and the same line and exits 0", async () => {
  const w = setup({ yes: true, lingerCode: 1 });
  expect(await w.go()).toBe(0);
  expect(w.err()).toContain("enable-linger failed");
  expect(w.err()).toContain("Access denied by polkit");
  expect(w.out()).toContain("stops when you log out");
});

test("a failed timer install runs no linger command, names the left steps and exits non-zero", async () => {
  const w = setup({ yes: true, failOn: "enable" });
  expect(await w.go()).not.toBe(0);
  expect(w.err()).toContain("boom");
  expect(w.err()).toContain("steps after it are left");
  expect(lingerRuns(w.runs)).toEqual([]);
  expect(w.prompts).toEqual([]);
});

test("on darwin init installs the launchd agents, shows no linger prompt and exits 0", async () => {
  const w = setup({ os: "darwin", yes: true });
  expect(await w.go()).toBe(0);
  expect(w.requests.every((r) => r.cmd === "launchctl")).toBe(true);
  expect(w.requests.length).toBeGreaterThan(0);
  expect(w.prompts).toEqual([]);
  expect(lingerRuns(w.runs)).toEqual([]);
  expect(w.out()).not.toContain("scheduler: skipped");
});
