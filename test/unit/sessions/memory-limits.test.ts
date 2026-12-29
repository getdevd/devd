import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import * as launchModule from "../../../src/sessions/claude/launch.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";
const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
const WORK_PROPERTIES = [
  "--slice=devd-work.slice",
  "--property=MemoryHigh=40%",
  "--property=MemoryMax=50%",
  "--property=MemorySwapMax=0",
  "--property=OOMPolicy=stop",
  "--property=OOMScoreAdjust=500",
];
const LEAD_PROPERTIES = [
  "--property=MemoryHigh=8%",
  "--property=MemoryMax=10%",
  "--property=OOMPolicy=stop",
];
const CAP = ["--user", "set-property", "--runtime", "devd-work.slice", "MemoryMax=60%"];

function spec(target: SessionTarget, home: string): SessionSpec {
  const cwd = join(home, "wt");
  return {
    target,
    cwd,
    rolePromptFile: join(cwd, "role.md"),
    firstMessage: "go",
    env: { HOME: home, PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
    tools: { mcpServers: {}, allowedTools: [] },
  };
}

function output(over: Partial<RunOutput> = {}): RunOutput {
  return {
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 1,
    ...over,
  };
}

/** The properties a launch gives its unit: the arguments between `--collect` and the working directory. */
function limitsOf(args: readonly string[]): string[] {
  const from = args.indexOf("--property=Type=forking") + 1;
  return args.slice(from, args.indexOf("--working-directory"));
}

describe("memory limits of a launched unit", () => {
  const plan = (target: SessionTarget, platform: string, resume = false) =>
    launchModule.claudeLaunch(spec(target, "/h"), { sessionId: ID, model: "m", platform, resume });

  test("an Engineer start and resume run in the work slice with the Engineer limits", () => {
    expect(limitsOf(plan(ENGINEER, "linux").args)).toEqual(WORK_PROPERTIES);
    expect(limitsOf(plan(ENGINEER, "linux", true).args)).toEqual(WORK_PROPERTIES);
  });

  test("the EM and a TL get the lower cap, no slice, no swap limit and no score", () => {
    const targets: SessionTarget[] = [{ role: "em" }, { role: "tl", project: "p" }];
    for (const target of targets) {
      const args = plan(target, "linux").args;
      expect(limitsOf(args)).toEqual(LEAD_PROPERTIES);
      expect(args.join(" ")).not.toContain("--slice");
      expect(args.join(" ")).not.toContain("OOMScoreAdjust");
      expect(args.join(" ")).not.toContain("MemorySwapMax");
    }
  });

  test("on darwin no role, start or resume has a slice or any memory property in its arguments", () => {
    const targets: SessionTarget[] = [ENGINEER, { role: "em" }, { role: "tl", project: "p" }];
    for (const target of targets) {
      for (const resume of [false, true]) {
        const args = plan(target, "darwin", resume).args;
        expect(args.some((a) => a.startsWith("--slice"))).toBe(false);
        for (const name of [
          "MemoryHigh",
          "MemoryMax",
          "MemorySwapMax",
          "OOMPolicy",
          "OOMScoreAdjust",
        ])
          expect(args.some((a) => a.includes(name))).toBe(false);
      }
    }
    expect(launchModule.memoryArgs?.("job", "darwin")).toEqual([]);
  });

  test("a detached job gets the Engineer limits and darwin gets none", () => {
    expect(launchModule.memoryArgs?.("job", "linux")).toEqual(WORK_PROPERTIES);
    expect(launchModule.memoryArgs?.("engineer", "darwin")).toEqual([]);
    expect(plan(ENGINEER, "darwin").args.some((a) => a.startsWith("--property="))).toBe(false);
  });
});

describe("the runner and the work slice", () => {
  function world(over: { capFails?: boolean; platform?: string } = {}) {
    const home = tempDir();
    mkdirSync(join(home, ".claude"));
    mkdirSync(join(home, "proc"));
    const requests: RunRequest[] = [];
    const clock = new FakeClock(1_000);
    const logger = new MemoryLogger(clock);
    const runner = createClaudeRunner({
      clock,
      logger,
      lockDir: join(home, "locks"),
      procDir: join(home, "proc"),
      model: "claude-opus-5-5",
      env: { HOME: home, XDG_RUNTIME_DIR: "/run/user/1000" },
      newId: () => ID,
      sandbox: { passed: false },
      platform: over.platform ?? "linux",
      exec: async (req) => {
        requests.push(req);
        if (req.cmd === "claude") return ok(output({ stdout: "1.0.0\n" }));
        if ((req.args ?? []).includes("set-property") && over.capFails === true)
          return ok(output({ exitCode: 1, stderr: "Access denied" }));
        return ok(output({ stdout: req.cmd === "systemctl" ? "active\n" : "" }));
      },
    });
    return { home, requests, runner, logger };
  }
  const order = (requests: readonly RunRequest[]) =>
    requests.filter((r) => r.cmd === "systemd-run" || (r.args ?? []).includes("set-property"));

  test("start caps the slice with the exact command before systemd-run", async () => {
    const w = world();
    expect((await w.runner.start(spec(ENGINEER, w.home))).ok).toBe(true);
    const [cap, run] = order(w.requests);
    expect(cap?.cmd).toBe("systemctl");
    expect(cap?.args).toEqual(CAP);
    expect(run?.cmd).toBe("systemd-run");
    expect(order(w.requests)).toHaveLength(2);
  });

  test("a detached job caps the slice first and runs with the job limits", async () => {
    const w = world();
    expect(await w.runner.detach(["done-handoff", "h-1"])).toEqual(ok(undefined));
    const [cap, run] = order(w.requests);
    expect(cap?.args).toEqual(CAP);
    expect(run?.args).toEqual(expect.arrayContaining(WORK_PROPERTIES));
  });

  test("a failed cap is a warning and the unit still starts", async () => {
    const w = world({ capFails: true });
    expect((await w.runner.start(spec(ENGINEER, w.home))).ok).toBe(true);
    expect(order(w.requests).map((r) => r.cmd)).toEqual(["systemctl", "systemd-run"]);
    const warned = w.logger.lines.filter(
      (e) => e.kind === "message" && e.level === "warn" && e.text.includes("work slice cap"),
    );
    expect(warned).toHaveLength(1);
  });

  test("an EM or TL start runs no cap command and no slice", async () => {
    const targets: SessionTarget[] = [{ role: "em" }, { role: "tl", project: "p" }];
    for (const target of targets) {
      const w = world();
      expect((await w.runner.start(spec(target, w.home))).ok).toBe(true);
      expect(w.requests.some((r) => (r.args ?? []).includes("set-property"))).toBe(false);
      expect(w.requests.some((r) => (r.args ?? []).includes("--slice=devd-work.slice"))).toBe(
        false,
      );
    }
  });

  test("a failed cap on a detached job warns once and the job still runs", async () => {
    const w = world({ capFails: true });
    expect(await w.runner.detach(["done-handoff", "h-1"])).toEqual(ok(undefined));
    expect(order(w.requests).map((r) => r.cmd)).toEqual(["systemctl", "systemd-run"]);
    const warned = w.logger.lines.filter(
      (e) => e.kind === "message" && e.level === "warn" && e.text.includes("work slice cap"),
    );
    expect(warned).toHaveLength(1);
  });

  test("an Engineer start after an EM and a TL start still gets its cap before its systemd-run", async () => {
    const w = world();
    await w.runner.start(spec({ role: "em" }, w.home));
    expect(order(w.requests).map((r) => r.cmd)).toEqual(["systemd-run"]);
    await w.runner.start(spec(ENGINEER, w.home));
    const seq = order(w.requests);
    expect(seq.map((r) => r.cmd)).toEqual(["systemd-run", "systemctl", "systemd-run"]);
    expect(seq[1]?.args).toEqual(CAP);
  });

  test("a failed cap is tried again on the next launch", async () => {
    const w = world({ capFails: true });
    expect((await w.runner.start(spec(ENGINEER, w.home))).ok).toBe(true);
    expect(await w.runner.detach(["done-handoff", "h-1"])).toEqual(ok(undefined));
    const caps = w.requests.filter((r) => (r.args ?? []).includes("set-property"));
    expect(caps).toHaveLength(2);
    expect(caps.every((c) => c.cmd === "systemctl" && c.args?.join(" ") === CAP.join(" "))).toBe(
      true,
    );
    expect(order(w.requests).map((r) => r.cmd)).toEqual([
      "systemctl",
      "systemd-run",
      "systemctl",
      "systemd-run",
    ]);
  });

  test("on darwin neither start nor detach adds a slice, a property or a cap", async () => {
    const w = world({ platform: "darwin" });
    await w.runner.start(spec(ENGINEER, w.home));
    await w.runner.detach(["done-handoff", "h-1"]);
    const text = w.requests.map((r) => `${r.cmd} ${(r.args ?? []).join(" ")}`).join("\n");
    expect(text).not.toContain("--slice");
    expect(text).not.toContain("set-property");
    expect(text).not.toContain("Memory");
    expect(text).not.toContain("OOM");
  });

  test("a cap command that cannot run is a warning too", async () => {
    const w = world();
    const run = createClaudeRunner({
      clock: new FakeClock(1_000),
      logger: w.logger,
      lockDir: join(w.home, "locks2"),
      procDir: join(w.home, "proc"),
      model: "m",
      env: { HOME: w.home, XDG_RUNTIME_DIR: "/run/user/1000" },
      newId: () => ID,
      sandbox: { passed: false },
      platform: "linux",
      exec: async (req) =>
        (req.args ?? []).includes("set-property")
          ? err({ kind: "spawn-failed", executable: "systemctl", detail: "not found" })
          : ok(output({ stdout: req.cmd === "systemctl" ? "active\n" : "1.0.0\n" })),
    });
    expect(await run.detach(["done-handoff", "h-1"])).toEqual(ok(undefined));
  });
});

describe("the sites that start a unit", () => {
  test("only the launch, the runner and the worker probe call systemd-run, and the probe has no limits", () => {
    const root = join(import.meta.dir, "../../../src");
    const found: Record<string, number> = {};
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts")) continue;
      const n = readFileSync(join(root, file), "utf8").split('"systemd-run"').length - 1;
      if (n > 0) found[file] = n;
    }
    expect(found).toEqual({
      "cli/poll.ts": 1,
      "cli/verify-detach.ts": 1,
      "sessions/linux-launch.ts": 1,
      "sessions/claude/runner.ts": 2,
      "sessions/claude/worker-probe.ts": 1,
      "tick/groom-unit.ts": 1,
      "tick/preflight.ts": 1,
    });
    expect(readFileSync(join(root, "sessions/claude/worker-probe.ts"), "utf8")).not.toContain(
      "Memory",
    );
  });
});
