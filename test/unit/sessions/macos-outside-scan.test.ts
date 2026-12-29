import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const PS = [
  "    1     0 /sbin/launchd",
  "   10     1 /opt/homebrew/bin/tmux",
  "   11    10 /bin/zsh",
  "   12    11 /usr/local/bin/claude",
  "   30     1 /usr/local/bin/codex",
  "   31     1 /usr/bin/ssh",
  "",
].join("\n");

type Answers = { ps?: string; load?: string; ncpu?: string; fail?: string; timeout?: string };

const nameOf = (req: RunRequest): string =>
  ({ ps: "ps", tmux: "tmux", "vm.loadavg": "load", "hw.ncpu": "ncpu" })[
    req.cmd === "sysctl" ? (req.args?.[1] ?? "") : req.cmd
  ] ?? req.cmd;

/** Command responses by name: `fail` exits 1 and `timeout` times out for that one command. */
const execOf =
  (a: Answers = {}) =>
  async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    const name = nameOf(req);
    const stdout: Record<string, string> = {
      tmux: "10\n",
      ps: a.ps ?? PS,
      load: a.load ?? "{ 2.50 1.00 0.50 }\n",
      ncpu: a.ncpu ?? "8\n",
    };
    const done = ran(a.fail === name ? 1 : 0, stdout[name] ?? "", a.fail === name ? "boom" : "");
    if (a.timeout !== name || !done.ok) return done;
    return { ok: true, value: { ...done.value, timedOut: true } };
  };

async function mod() {
  const m = await import("../../../src/sessions/macos/outside-scan.ts").catch(() => null);
  expect(m?.scanOutsideMacos).toBeDefined();
  if (m === null) throw new Error("unreachable");
  return m;
}

async function scan(a: Answers, sessions: string[] = [A]) {
  const m = await mod();
  const clock = new FakeClock(0);
  return m.scanOutsideMacos({ clock, logger: new MemoryLogger(clock), exec: execOf(a) }, sessions);
}

/** `outsideWork` of the macOS runner, with the commands answered by `execOf`. */
async function viaRunner(a: Answers, calls: string[] = []) {
  const m = await import("../../../src/sessions/macos/runner.ts").catch(() => null);
  expect(m?.createMacosRunner).toBeDefined();
  if (m === null) throw new Error("unreachable");
  const clock = new FakeClock(0);
  const exec = execOf(a);
  const runner = m.createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    model: "m",
    env: {},
    exec: async (req) => {
      calls.push(req.cmd);
      return exec(req);
    },
  });
  return runner.outsideWork([A]);
}

describe("macos outside scan", () => {
  test("load: the first number is the 1-minute load", async () => {
    const m = await mod();
    const r = m.parseLoad("{ 2.50 1.00 0.50 }");
    expect(r.ok && r.value).toBe(2.5);
    expect(m.parseLoad("{ x 1 2 }").ok).toBe(false);
    expect(m.parseLoad("").ok).toBe(false);
  });

  test("foreign agents: an agent outside the session's tmux server is listed", async () => {
    const r = await scan({});
    expect(r.ok && r.value.foreign.map((f) => f.pid)).toEqual([30]);
  });

  test("foreign agents: none are listed when every agent descends from a session", async () => {
    const r = await scan({ ps: PS.replace("   30     1 /usr/local", "   30    10 /usr/local") });
    expect(r.ok && r.value.foreign).toEqual([]);
  });

  test("foreign agents: a missing parent is an error", async () => {
    const r = await scan({ ps: "  40  99 /usr/local/bin/claude\n" });
    expect(r.ok).toBe(false);
  });

  test.each([["0"], ["-4"], ["2.5"], ["8x"], [""]])("cores: %p is an error", async (ncpu) => {
    const m = await mod();
    expect(m.parseCores(ncpu).ok).toBe(false);
  });

  test("cores: 8 gives 8", async () => {
    const m = await mod();
    const r = m.parseCores("8\n");
    expect(r.ok && r.value).toBe(8);
  });

  test.each([["ps"], ["load"], ["ncpu"]])("ps failure: %p exits non-zero", async (fail) => {
    expect((await scan({ fail })).ok).toBe(false);
    expect((await viaRunner({ fail })).ok).toBe(false);
  });

  test.each([["ps"], ["load"], ["ncpu"]])("ps failure: %p times out", async (timeout) => {
    expect((await scan({ timeout })).ok).toBe(false);
    expect((await viaRunner({ timeout })).ok).toBe(false);
  });

  test("ps failure: empty stdout with exit 0 is an error", async () => {
    expect((await scan({ ps: "" })).ok).toBe(false);
    expect((await viaRunner({ ps: "" })).ok).toBe(false);
  });

  test("runner: outsideWork returns the scanner's result", async () => {
    const calls: string[] = [];
    const r = await viaRunner({}, calls);
    expect(r.ok && r.value.foreign.map((f) => f.pid)).toEqual([30]);
    expect(r.ok && [r.value.load1, r.value.cores]).toEqual([2.5, 8]);
    expect(calls).toContain("ps");
    expect(calls).not.toContain("nproc");
  });
});
