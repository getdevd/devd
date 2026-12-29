/** `devd doctor` names Codex only when the config uses it, and then runs the checks of a Codex start. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { doctorCommand } from "../../../src/cli/doctor.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { checkCodexLaunch } from "../../../src/sessions/claude/runner.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

const done = (code: number, stdout = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode: code,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });

const VERBS = {
  preToolUse: "codex-pre-tool",
  sessionStart: "codex-session-start",
  userPromptSubmit: "codex-prompt-submit",
  stop: "codex-stop",
};

/** The `hooks/list` reply of a Codex that trusts every devd hook of `home`. */
const trusted = (home: string) =>
  `${JSON.stringify({
    id: 2,
    result: {
      data: [
        {
          errors: [],
          hooks: Object.entries(VERBS).map(([eventName, verb]) => ({
            eventName,
            command: `devd hook ${verb}`,
            enabled: true,
            trustStatus: "trusted",
            sourcePath: join(home, "hooks.json"),
            matcher: null,
          })),
        },
      ],
    },
  })}\n`;

type Fail = "login" | "sandbox" | "hooks" | "none";

const NO_HOOKS = `${JSON.stringify({ id: 2, result: { data: [{ errors: [], hooks: [] }] } })}\n`;

/** A Codex that answers each call, and fails the one that `fail` names. */
function fakeCodex(home: string, fail: Fail, calls: RunRequest[]) {
  const answers: Record<string, Result<RunOutput, RunError>> = {
    login: done(fail === "login" ? 1 : 0),
    sandbox: done(fail === "sandbox" ? 1 : 0),
    "app-server": done(0, fail === "hooks" ? NO_HOOKS : trusted(home)),
  };
  return async (req: RunRequest): Promise<Result<RunOutput, RunError>> => {
    calls.push(req);
    const args = req.args ?? [];
    const key = args.includes("app-server") ? "app-server" : (args[0] ?? "");
    return req.cmd === "codex" ? (answers[key] ?? done(0)) : done(0);
  };
}

type Opts = {
  config?: Record<string, unknown>;
  codex?: "found" | "missing" | "broken";
  fail?: Fail;
  args?: string[];
};

async function doctor(opts: Opts = {}) {
  const home = tempDir();
  const codexHome = join(home, "codex");
  mkdirSync(codexHome, { mode: 0o700 });
  mkdirSync(join(home, ".devd"));
  writeClaudePlugins(home);
  const config = { ...opts.config };
  if (config.engineer_runners !== undefined)
    config.engineer_runners = { codex: { home: codexHome } };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const calls: RunRequest[] = [];
  let out = "";
  const never = () => {
    throw new Error("not available");
  };
  const state = opts.codex ?? "found";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, PATH: "/usr/bin" },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) =>
      c === "devd" ? "/usr/bin/devd" : c === "codex" && state === "missing" ? null : whichAll(c),
    tracker: never,
    reviewer: never,
    verifyResults: never,
    runner: never,
    codeHost: never,
    git: never,
    readStdin: async () => "",
    probe: fakeProbe({
      toolVersion: async (tool) =>
        tool === "codex" && state === "broken"
          ? { exitCode: 1, output: "" }
          : { exitCode: 0, output: `${tool} 1.2.3` },
    }),
    version: TEST_VERSION,
    exec: fakeCodex(codexHome, opts.fail ?? "none", calls),
  };
  const code = await doctorCommand(opts.args ?? [], deps);
  return { code, out, calls, codexHome, home };
}

const Report = z.object({
  ok: z.boolean(),
  tools: z.record(z.string(), z.string()),
  tool_failures: z.array(z.object({ check: z.string() })),
  codex_engineer: z.string().optional(),
});
const reportOf = (out: string) => Report.parse(JSON.parse(out));

const ENGINEER = { engineer_runners: { codex: {} } };

describe("devd doctor without a Codex use", () => {
  test("a missing, broken or found Codex shows no Codex line, field or command", async () => {
    const states: NonNullable<Opts["codex"]>[] = ["missing", "broken", "found"];
    for (const codex of states) {
      const text = await doctor({ codex });
      expect(text.out.toLowerCase()).not.toContain("codex");
      expect(text.calls).toHaveLength(0);
      expect(text.code).toBe(0);
      const json = await doctor({ codex, args: ["--json"] });
      const report = reportOf(json.out);
      expect(report.codex_engineer).toBeUndefined();
      expect(report.tool_failures.some((f) => f.check === "tool:codex")).toBe(false);
      expect(report.tools.codex).toBe(codex);
      expect(report.ok).toBe(true);
    }
  });

  test("a Codex first reviewer keeps the failure line and a false ok", async () => {
    const config = { reviewers: { default: [{ tool: "codex" }] } };
    const missing = await doctor({ config, codex: "missing" });
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("FAIL codex missing\n");
    const broken = await doctor({ config, codex: "broken" });
    expect(broken.code).toBe(1);
    expect(broken.out).toContain("FAIL tool:codex broken");
    expect(reportOf((await doctor({ config, codex: "missing", args: ["--json"] })).out).ok).toBe(
      false,
    );
  });
});

describe("devd doctor with engineer_runners.codex", () => {
  test("passing login, sandbox and hook trust is ok", async () => {
    const res = await doctor({ config: ENGINEER });
    expect(res.out).toContain("ok   codex engineer\n");
    expect(res.code).toBe(0);
    const names = res.calls.map((c) => (c.args ?? [])[0]);
    expect(names).toContain("login");
    expect(names).toContain("sandbox");
    expect(
      reportOf((await doctor({ config: ENGINEER, args: ["--json"] })).out).codex_engineer,
    ).toBe("ok");
  });

  const cases: [string, Opts, string][] = [
    ["a missing binary", { codex: "missing" }, "codex is missing (fix: install codex)"],
    ["a broken binary", { codex: "broken" }, "codex is broken"],
    [
      "a login that is not valid",
      { fail: "login" },
      "Codex worker login is unavailable (fix: run codex login",
    ],
    ["a sandbox that does not hold", { fail: "sandbox" }, "Codex workspace sandbox is unavailable"],
    ["hooks that are not trusted", { fail: "hooks" }, "Codex has not confirmed trust"],
  ];
  for (const [name, opts, text] of cases) {
    test(`${name} fails with its reason and fix`, async () => {
      const res = await doctor({ config: ENGINEER, ...opts });
      expect(res.code).toBe(1);
      expect(res.out).toContain(`FAIL codex engineer: ${text}`);
      expect(res.out).toContain("(fix: ");
      const json = reportOf((await doctor({ config: ENGINEER, ...opts, args: ["--json"] })).out);
      expect(json.codex_engineer).toBe("fail");
      expect(json.ok).toBe(false);
    });
  }

  test("a start refuses with the same reason for the same failure", async () => {
    const expected: Record<string, string> = {
      login: "Codex worker login is unavailable",
      sandbox:
        "Codex workspace sandbox is unavailable; verify user namespaces for the worker's Codex binary",
      hooks: "Codex has not confirmed trust for all devd worker hooks.",
    };
    const fails: Fail[] = ["login", "sandbox", "hooks"];
    for (const fail of fails) {
      const home = tempDir();
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const spec: SessionSpec = {
        target: { role: "engineer", card: LinearId.parse("A-1"), model: "gpt-x" },
        cwd: home,
        rolePromptFile: join(home, "role.md"),
        firstMessage: "Start.",
        sessionId: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
        env: {},
        tools: { mcpServers: {}, allowedTools: [] },
      };
      const reason = await checkCodexLaunch(spec, {
        platform: "linux",
        home,
        env: {},
        limits: undefined,
        effort: undefined,
        network: false,
        exec: fakeCodex(home, fail, []),
        clock: new FakeClock(1),
        logger: new MemoryLogger(new FakeClock(1)),
      });
      expect(reason).toContain(expected[fail] ?? "");
      const res = await doctor({ config: ENGINEER, fail });
      expect(res.out).toContain(`FAIL codex engineer: ${reason}`);
      expect(res.out).toContain(expected[fail] ?? "");
    }
  });
});
