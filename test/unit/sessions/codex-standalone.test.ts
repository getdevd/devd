import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { trustedCodexHooks } from "../../../src/sessions/codex/hooks.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EVENTS = {
  preToolUse: "codex-pre-tool",
  sessionStart: "codex-session-start",
  userPromptSubmit: "codex-prompt-submit",
  stop: "codex-stop",
};

const reply = (home: string, status: string) =>
  JSON.stringify({
    id: 2,
    result: {
      data: [
        {
          errors: [],
          hooks: Object.entries(EVENTS).map(([eventName, verb]) => ({
            eventName,
            command: `devd hook ${verb}`,
            enabled: true,
            trustStatus: status,
            sourcePath: join(home, "hooks.json"),
            matcher: null,
          })),
        },
      ],
    },
  });

/** A `codex` that answers the list request on its second line and prints a log line first. */
type Seen = {
  cmd: string;
  args: readonly string[];
  path: string | undefined;
  open: string | undefined;
};

/** A fake run(): it records the request and answers like codex does, a log line first. */
function fakeRun(home: string, status: string, seen: Seen[]) {
  return async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    seen.push({
      cmd: req.cmd,
      args: req.args ?? [],
      path: req.env?.PATH,
      open: req.stdinOpenUntil,
    });
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: `starting\n${reply(home, status)}\n`,
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
  };
}

const check = (home: string, status: string, seen: Seen[]) => {
  const clock = new FakeClock(0);
  return trustedCodexHooks(
    home,
    home,
    { PATH: "/fake/bin", HOME: home },
    { clock, logger: new MemoryLogger(clock) },
    fakeRun(home, status, seen),
  );
};

describe("the hooks query", () => {
  test("asks codex directly, with no shell, and reports trusted hooks as trusted", async () => {
    const home = tempDir();
    mkdirSync(home, { recursive: true });
    const seen: Seen[] = [];
    expect(await check(home, "trusted", seen)).toBe(true);
    expect(seen.map((r) => [r.cmd, r.args, r.open])).toEqual([
      ["codex", ["--enable", "hooks", "app-server"], '"id":2'],
    ]);
    expect(seen[0]?.path).toContain("/fake/bin");
  });

  test("reports hooks that are not trusted", async () => {
    const home = tempDir();
    expect(await check(home, "untrusted", [])).toBe(false);
  });
});

describe("placement of a Codex Engineer on the main machine", () => {
  test("a standalone macOS install that sets the runner may host Codex", async () => {
    const mod = await import("../../../src/sessions/spawn.ts").catch(() => null);
    expect(mod?.standaloneCodexHost).toBeDefined();
    const host = mod?.standaloneCodexHost;
    const config = { engineer_runners: { codex: { home: "/h" } } };
    expect(host?.(config, "darwin")).toBe(true);
    expect(host?.(config, "linux")).toBe(false);
    expect(host?.({}, "darwin")).toBe(false);
    expect(host?.({ ...config, machines: { m: {} } }, "darwin")).toBe(false);
    expect(host?.({ ...config, hq: {} }, "darwin")).toBe(false);
  });

  test("machineListsRunner still reads only the machines", async () => {
    const { machineListsRunner } = await import("../../../src/sessions/spawn.ts");
    expect(machineListsRunner({ a: { engineer_runners: ["codex"] } }, "codex")).toBe(true);
    expect(machineListsRunner({ a: {} }, "codex")).toBe(false);
    expect(machineListsRunner({}, "codex")).toBe(false);
  });
});

describe("runnerPlacement of a standalone install", () => {
  const request = {
    target: {
      role: "engineer",
      card: "A-1",
      model: "gpt-x",
      launch: { runner: "codex", provider: "openai" },
    },
  };
  const place = async (localCodex: { configured: boolean; darwin: boolean } | undefined) => {
    const mod = await import("../../../src/sessions/spawn.ts").catch(() => null);
    expect(mod?.runnerPlacement).toBeDefined();
    if (mod === null) throw new Error("spawn.ts did not load");
    return mod.runnerPlacement(
      JSON.parse(JSON.stringify(request)),
      JSON.parse(JSON.stringify({ machines: {}, localCodex })),
    );
  };
  const detail = (res: Awaited<ReturnType<typeof place>>) =>
    res.ok ? "" : JSON.stringify(res.error);

  test("macOS with the runner set keeps the main machine", async () => {
    expect((await place({ configured: true, darwin: true })).ok).toBe(true);
  });

  test("without the setting the refusal names engineer_runners.codex.home", async () => {
    const res = await place({ configured: false, darwin: true });
    expect(res.ok).toBe(false);
    expect(detail(res)).toContain("engineer_runners.codex.home");
  });

  test("Linux with the setting is refused and the refusal names macOS", async () => {
    const res = await place({ configured: true, darwin: false });
    expect(res.ok).toBe(false);
    expect(detail(res)).toContain("needs macOS or a worker machine");
  });

  test("an install with machines still needs a machine that lists the runner", async () => {
    const res = await place(undefined);
    expect(res.ok).toBe(false);
    expect(detail(res)).toContain("engineer_runners list");
  });
});
