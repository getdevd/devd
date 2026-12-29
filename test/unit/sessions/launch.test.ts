import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchLimits, loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { CODEX_VERIFY_TIMEOUT_MS } from "../../../src/remote/worker.ts";
import { claudeLaunch, disallowedTools } from "../../../src/sessions/claude/launch.ts";
import { codexLaunch } from "../../../src/sessions/codex/launch.ts";
import { macosLaunch } from "../../../src/sessions/macos/launch.ts";
import {
  CODEX_ENGINEER_VARIABLE,
  CREDENTIAL_VARIABLES,
  type SessionSpec,
  type SessionTarget,
  sessionName,
  VERIFIER_STAGING_PROOF_TOOLS,
  VERIFIER_STAGING_SECRET_FILE,
} from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

test("the authenticated Linux Codex verifier reaches its relay without Engineer privileges", () => {
  const options = {
    sessionId: ID,
    model: "gpt-6.1-sol",
    roleInstructions: "Follow the Engineer role.",
    codexHome: "/trial/codex",
    staging: { directory: "/trial/staging", bin: "/trial/bin" },
    secretPath: "/trial/secret",
    platform: "linux",
  };
  const target: Extract<SessionTarget, { role: "engineer" }> = {
    role: "engineer",
    card: LinearId.parse("A-1"),
    launch: { runner: "codex", provider: "openai" },
  };
  const authenticated = spec(target, { secret: "test-session-secret" });
  const isolated = codexLaunch(authenticated, options);
  const connected = codexLaunch(authenticated, { ...options, networkAccess: true });
  expect(isolated.args).toContain("codex-relay");
  expect(isolated.args).toContain("permissions.devd_engineer.network.enabled=false");
  expect(connected.args).not.toContain("codex-relay");
  expect(connected.args).toContain("permissions.devd_engineer.network.enabled=true");
  expect(isolated.args).not.toContain("test-session-secret");

  const verifier = codexLaunch(
    { ...authenticated, target: { ...target, verifier: true } },
    options,
  );
  expect(verifier.args).toContain("codex-relay");
  expect(verifier.args).toContain("permissions.devd_engineer.network.enabled=false");
  expect(verifier.env.DEVD_CODEX_VERIFIER).toBe("1");
  expect(verifier.env[CODEX_ENGINEER_VARIABLE]).toBeUndefined();
});

test("the Codex relay accepts the publication deadline only for publication", async () => {
  const relay = await import("../../../src/sessions/codex/relay-request.ts").catch(() => null);
  const path = join(tempDir(), "publication.request");
  const request = {
    args: ["hq", "codex-publish", "MOX-1"],
    timeoutMs: CODEX_VERIFY_TIMEOUT_MS + 30_000,
  };
  writeFileSync(path, JSON.stringify(request));
  expect(await relay?.readRelayRequest(path)).toEqual(request);

  writeFileSync(path, JSON.stringify({ ...request, args: ["tell", "em", "progress"] }));
  expect(await relay?.readRelayRequest(path)).toBeNull();

  writeFileSync(path, JSON.stringify({ ...request, timeoutMs: request.timeoutMs + 1 }));
  expect(await relay?.readRelayRequest(path)).toBeNull();
});

test("Codex uses the shared supervisor and resumes the native session ID", () => {
  const native = "1b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
  const plan = codexLaunch(spec(ENGINEER, { firstMessage: "read the inbox" }), {
    sessionId: ID,
    nativeSessionId: native,
    context: { context_tokens: 250000, autocompact_tokens: 200000 },
    model: "gpt-6.1-sol",
    roleInstructions: "Follow the Engineer role.",
    codexHome: "/trial/codex",
    platform: "linux",
  });
  expect(plan.cmd).toBe("systemd-run");
  expect(plan.unit).toBe(`devd-session-${ID}`);
  expect(plan.env.CODEX_HOME).toBe("/trial/codex");
  expect(plan.args).toContain(`devd-${ID}`);
  expect(plan.args).toContain("OPENAI_API_KEY");
  expect(plan.args.slice(plan.args.indexOf("codex"))).toEqual([
    "codex",
    "--no-daemon",
    "--enable",
    "hooks",
    "--disable",
    "multi_agent",
    "--no-alt-screen",
    "-c",
    'default_permissions="devd_engineer"',
    "-c",
    'permissions.devd_engineer.filesystem={"/"="read",":workspace_roots"="write"}',
    "-c",
    "permissions.devd_engineer.network.enabled=false",
    "--ask-for-approval",
    "never",
    "--model",
    "gpt-6.1-sol",
    "-c",
    'developer_instructions="Follow the Engineer role."',
    "-c",
    "model_context_window=250000",
    "-c",
    "model_auto_compact_token_limit=200000",
    "resume",
    native,
    "--",
    "read the inbox",
  ]);
});

const CALLER_ENV = {
  HOME: "/home/u",
  PATH: "/usr/bin:/bin",
  XDG_RUNTIME_DIR: "/run/user/1000",
  DEVD_TEST_KEY_ONE: "linear-key-value",
  ANTHROPIC_BASE_URL: "https://proxy.invalid",
  ANTHROPIC_AUTH_TOKEN: "auth-token-value",
  ANTHROPIC_API_KEY: "api-key-value",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value",
  DEVD_CARD: "STALE-1",
  DEVD_WORKTREE: "/stale",
  UNSET: undefined,
};

function spec(target: SessionTarget, over: Partial<SessionSpec> = {}): SessionSpec {
  return {
    target,
    cwd: "/repo/.devd/worktrees/A-1",
    rolePromptFile: "/home/u/.devd/roles/engineer.md",
    firstMessage: "Start card A-1.",
    env: CALLER_ENV,
    tools: { mcpServers: {}, allowedTools: [] },
    ...over,
  };
}

const ENGINEER: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };

test("configured Engineers and verifiers get staging paths and tools in each runtime", () => {
  const verifierStaging = {
    secret_file: "/staging/sign-in",
    proof_tools: ["signin", "staging-log"],
  };
  const options = { sessionId: ID, model: "m", roleInstructions: "Verify the landing." };
  const inputs = {
    ...CALLER_ENV,
    [VERIFIER_STAGING_SECRET_FILE]: "/incorrect/path",
    [VERIFIER_STAGING_PROOF_TOOLS]: '["incorrect-tool"]',
  };
  for (const launch of [claudeLaunch, codexLaunch, macosLaunch]) {
    const verifier = { ...ENGINEER, verifier: true };
    const build = launch(spec(ENGINEER, { env: inputs, verifierStaging }), options);
    const withoutSettings = launch(spec(verifier, { env: inputs }), options);
    const tester = launch(
      spec({ ...verifier, tester: true }, { env: inputs, verifierStaging }),
      options,
    );
    const granted = launch(spec(verifier, { env: inputs, verifierStaging }), options);
    expect(granted.env[VERIFIER_STAGING_SECRET_FILE]).toBe("/staging/sign-in");
    expect(granted.env[VERIFIER_STAGING_PROOF_TOOLS]).toBe('["signin","staging-log"]');
    expect(build.env[VERIFIER_STAGING_SECRET_FILE]).toBe("/staging/sign-in");
    expect(build.env[VERIFIER_STAGING_PROOF_TOOLS]).toBe('["signin","staging-log"]');
    for (const denied of [withoutSettings, tester]) {
      for (const name of [VERIFIER_STAGING_SECRET_FILE, VERIFIER_STAGING_PROOF_TOOLS]) {
        expect(denied.env[name]).toBeUndefined();
        expect(denied.args[denied.args.indexOf(name) - 1]).toBe("-u");
      }
    }
  }
});

/** The claude argv inside the wrappers: everything after the `claude` word. */
function claudeArgs(args: readonly string[]): string[] {
  const at = args.indexOf("claude");
  expect(at).toBeGreaterThan(0);
  return args.slice(at + 1);
}

/** The value after `flag`, which must appear exactly once. */
function flag(args: readonly string[], name: string): string | undefined {
  expect(args.filter((a) => a === name)).toHaveLength(1);
  return args[args.indexOf(name) + 1];
}

const UNUSED = [
  "Artifact",
  "SendFeedback",
  "Workflow",
  "AskUserQuestion",
  "ScheduleWakeup",
  "ReportFindings",
  "ReadNotifications",
  "ListAgents",
  "Skill",
];

/** The EM uses the choice pop-up, so its default deny list lacks AskUserQuestion. */
const UNUSED_FOR_EM = UNUSED.filter((name) => name !== "AskUserQuestion" && name !== "Artifact");

/** The tools a role loads beyond the base four. */
const ROLE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  tl: ["Agent"],
  em: ["Agent", "ToolSearch", "PushNotification", "AskUserQuestion", "Artifact"],
};

describe("session names", () => {
  test("em, tl:<project> and eng:<card>", () => {
    expect(sessionName({ role: "em" })).toBe("em");
    expect(sessionName({ role: "tl", project: "p1" })).toBe("tl:p1");
    expect(sessionName(ENGINEER)).toBe("eng:A-1");
  });
});

describe("claude launch request", () => {
  test("is one systemd-run --user unit hosting a tmux terminal that runs claude", () => {
    const plan = claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "claude-opus-5-5" });
    expect(plan.cmd).toBe("systemd-run");
    const sep = plan.args.indexOf("--");
    const unitArgs = plan.args.slice(0, sep);
    expect(unitArgs).toContain("--user");
    expect(flag(unitArgs, "--unit")).toBe(plan.unit);
    expect(plan.unit).toBe(`devd-session-${ID}`);
    expect(flag(unitArgs, "--working-directory")).toBe("/repo/.devd/worktrees/A-1");
    expect(unitArgs).toContain("--property=Type=forking");
    // The terminal host: a detached tmux session on its own server socket.
    expect(plan.args.slice(sep + 1, sep + 9)).toEqual([
      "tmux",
      "-L",
      `devd-${ID}`,
      "new-session",
      "-d",
      "-s",
      `devd-${ID}`,
      "-c",
    ]);
  });

  test("passes the fixed session id, the name, model, permission mode, role prompt and first message", () => {
    const plan = claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "claude-opus-5-5" });
    const args = claudeArgs(plan.args);
    expect(flag(args, "--session-id")).toBe(ID);
    expect(flag(args, "--remote-control")).toBe("eng:A-1");
    expect(flag(args, "--model")).toBe("claude-opus-5-5");
    expect(flag(args, "--permission-mode")).toBe("bypassPermissions");
    expect(args).toContain("--allow-dangerously-skip-permissions");
    expect(flag(args, "--append-system-prompt-file")).toBe("/home/u/.devd/roles/engineer.md");
    // The first message is the last argument, after `--`, so no flag can swallow it.
    expect(args.slice(-2)).toEqual(["--", "Start card A-1."]);
  });

  test("names each role's session for Remote Control", () => {
    const cases: [SessionTarget, string][] = [
      [{ role: "em" }, "Dave"],
      [{ role: "tl", project: "p1" }, "tl:p1"],
      [ENGINEER, "eng:A-1"],
    ];
    for (const [target, name] of cases) {
      const plan = claudeLaunch(spec(target), { sessionId: ID, model: "m" });
      expect(flag(claudeArgs(plan.args), "--remote-control")).toBe(name);
    }
  });

  test("denies the deny list through --disallowedTools; no role is denied git commit there", () => {
    const eng = claudeArgs(claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "m" }).args);
    const at = eng.indexOf("--disallowedTools");
    const denied = eng.slice(at + 1, eng.indexOf("--tools"));
    expect(denied).toEqual(disallowedTools("engineer"));
    for (const rule of [
      "Bash(git push:*)",
      "Bash(gh pr create:*)",
      "Bash(gh pr merge:*)",
      "Bash(git config core.hooksPath:*)",
    ])
      expect(denied).toContain(rule);
    expect(denied).not.toContain("Bash(git commit:*)");
  });

  test("passes the MCP servers and allowed tools only when the spec has them", () => {
    const none = claudeArgs(claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "m" }).args);
    expect(none).not.toContain("--mcp-config");
    expect(none).not.toContain("--allowedTools");
    const servers = { linear: { type: "http", url: "https://mcp.invalid/mcp" } };
    const withTools = claudeArgs(
      claudeLaunch(
        spec(ENGINEER, {
          tools: { mcpServers: servers, allowedTools: ["mcp__linear__get_issue", "Read"] },
        }),
        { sessionId: ID, model: "m" },
      ).args,
    );
    expect(JSON.parse(flag(withTools, "--mcp-config") ?? "")).toEqual({ mcpServers: servers });
    const at = withTools.indexOf("--allowedTools");
    expect(withTools.slice(at + 1, at + 3)).toEqual(["mcp__linear__get_issue", "Read"]);
  });

  test("loads only the session tools, for every role, on start and resume", () => {
    const servers = { linear: { type: "http", url: "https://mcp.invalid/mcp" } };
    const targets: SessionTarget[] = [ENGINEER, { role: "tl", project: "p1" }, { role: "em" }];
    for (const target of targets)
      for (const resume of [false, true]) {
        const args = claudeArgs(
          claudeLaunch(spec(target, { tools: { mcpServers: servers, allowedTools: [] } }), {
            sessionId: ID,
            model: "m",
            resume,
          }).args,
        );
        expect(args.filter((a) => a === "--tools")).toHaveLength(1);
        const at = args.indexOf("--tools");
        const tools = ["Bash", "Read", "Edit", "Write", ...(ROLE_TOOLS[target.role] ?? [])];
        expect(args.slice(at + 1, at + 1 + tools.length)).toEqual(tools);
        expect(args[at + 1 + tools.length]).toBe("--disable-slash-commands");
        expect(args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--tools"))).toEqual([
          "Bash(git push:*)",
          "Bash(gh pr create:*)",
          "Bash(gh pr merge:*)",
          "Bash(git config core.hooksPath:*)",
          ...(target.role === "em" ? UNUSED_FOR_EM : UNUSED),
          ...(target.role === "tl" ? [] : ["Agent"]),
        ]);
        expect(args).toContain("--strict-mcp-config");
        expect(args).toContain("--mcp-config");
        expect(args.slice(-2)).toEqual(["--", "Start card A-1."]);
        expect(args.indexOf("--")).toBe(args.length - 2);
      }
  });

  test("keeps --allowedTools and --disallowedTools beside --tools", () => {
    const args = claudeArgs(
      claudeLaunch(
        spec(ENGINEER, { tools: { mcpServers: {}, allowedTools: ["Read", "Bash(ls:*)"] } }),
        { sessionId: ID, model: "m" },
      ).args,
    );
    const allowed = args.indexOf("--allowedTools");
    expect(args.slice(allowed + 1, allowed + 3)).toEqual(["Read", "Bash(ls:*)"]);
    const denied = args.indexOf("--disallowedTools");
    expect(args.slice(denied + 1, denied + 5)).toEqual([
      "Bash(git push:*)",
      "Bash(gh pr create:*)",
      "Bash(gh pr merge:*)",
      "Bash(git config core.hooksPath:*)",
    ]);
    const at = args.indexOf("--tools");
    expect(args.slice(at + 1, at + 5)).toEqual(["Bash", "Read", "Edit", "Write"]);
  });

  test("sets PATH with ~/.local/bin first and the DEVD_* variables, and drops a stale DEVD_CARD", () => {
    const plan = claudeLaunch(spec({ role: "tl", project: "p1" }), { sessionId: ID, model: "m" });
    expect(plan.env.PATH).toBe("/home/u/.local/bin:/usr/bin:/bin");
    expect(plan.env.DEVD_SESSION_ID).toBe(ID);
    expect(plan.env.DEVD_ROLE).toBe("tl");
    expect(plan.env.DEVD_PROJECT).toBe("p1");
    expect(plan.env.DEVD_CARD).toBeUndefined();
    expect(plan.env.DEVD_WORKTREE).toBeUndefined();
    const eng = claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "m" });
    expect(eng.env.DEVD_CARD).toBe("A-1");
    expect(eng.env.DEVD_PROJECT).toBeUndefined();
    expect(eng.env.DEVD_ROLE).toBe("engineer");
    // The pre-edit hook reads the Engineer's write boundary from here.
    expect(eng.env.DEVD_WORKTREE).toBe("/repo/.devd/worktrees/A-1");
  });

  test("hands every session variable to the unit by name only, never by value", () => {
    const plan = claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "m" });
    const sep = plan.args.indexOf("--");
    const names = plan.args
      .slice(0, sep)
      .flatMap((a, i, all) => (all[i - 1] === "--setenv" ? [a] : []));
    expect(names.sort()).toEqual(Object.keys(plan.env).sort());
    expect(plan.args.join(" ")).not.toContain("linear-key-value");
  });

  test("passes only the allowlisted, non-secret names to the unit", () => {
    const env = {
      HOME: "/home/u",
      USER: "u",
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "xterm",
      TZ: "UTC",
      XDG_RUNTIME_DIR: "/run/user/1000",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      XDG_CONFIG_HOME: "/home/u/.config",
      XDG_FAKE_TOKEN: "xdg-token-value",
      LC_FAKE_TOKEN: "lc-token-value",
      LANGUAGE: "en",
      LINEAR_API_KEY: "linear-key-value",
      GITHUB_TOKEN: "github-token-value",
      GH_TOKEN: "gh-token-value",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      ANTHROPIC_BASE_URL: "https://proxy.invalid",
      ANTHROPIC_AUTH_TOKEN: "auth-token-value",
      ANTHROPIC_API_KEY: "api-key-value",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value",
    };
    const plan = claudeLaunch(spec(ENGINEER, { env }), { sessionId: ID, model: "m" });
    const sep = plan.args.indexOf("--");
    const names = plan.args
      .slice(0, sep)
      .flatMap((a, i, all) => (all[i - 1] === "--setenv" ? [a] : []));
    expect(names.sort()).toEqual(
      [
        "CLAUDE_CONFIG_DIR",
        "COMPOSE_PROJECT_NAME",
        "DEVD_CARD",
        "DEVD_ROLE",
        "DEVD_SESSION_ID",
        "DEVD_WORKTREE",
        "DISABLE_AUTOUPDATER",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_KEY_0",
        "GIT_CONFIG_VALUE_0",
        "HOME",
        "LANG",
        "LANGUAGE",
        "LC_ALL",
        "PATH",
        "TERM",
        "TZ",
        "USER",
        "XDG_CONFIG_HOME",
        "XDG_RUNTIME_DIR",
      ].sort(),
    );
    // systemd-run itself gets no other variable either, so nothing else can reach the unit.
    expect(Object.keys(plan.env).sort()).toEqual(names.sort());
    const text = JSON.stringify(plan);
    expect(names).not.toContain("XDG_FAKE_TOKEN");
    expect(names).not.toContain("LC_FAKE_TOKEN");
    for (const value of [
      "linear-key-value",
      "github-token-value",
      "gh-token-value",
      "oauth-token",
      "xdg-token-value",
      "lc-token-value",
    ])
      expect(text).not.toContain(value);
  });

  test("unsets credentials and verifier-only values at the Engineer process boundary", () => {
    const plan = claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "m" });
    for (const name of CREDENTIAL_VARIABLES) {
      expect(plan.env[name]).toBeUndefined();
    }
    const at = plan.args.indexOf("env");
    expect(at).toBeGreaterThan(0);
    const unsets = plan.args
      .slice(at + 1, plan.args.indexOf("claude"))
      .flatMap((a, i, all) => (all[i - 1] === "-u" ? [a] : []));
    expect(unsets.sort()).toEqual(
      [
        ...CREDENTIAL_VARIABLES,
        VERIFIER_STAGING_SECRET_FILE,
        VERIFIER_STAGING_PROOF_TOOLS,
        CODEX_ENGINEER_VARIABLE,
        "DEVD_CODEX_VERIFIER",
        "TMUX",
        "TMUX_PANE",
      ].sort(),
    );
    const text = plan.args.join(" ");
    for (const value of ["auth-token-value", "api-key-value", "oauth-token-value", "proxy.invalid"])
      expect(text).not.toContain(value);
  });
});

describe("claude launch limits", () => {
  const TL: SessionTarget = { role: "tl", project: "p1" };
  const limits = { contextTokens: 250000, autocompactPercent: 80 };

  for (const resume of [false, true]) {
    test(`a TL ${resume ? "resume" : "start"} carries the window flag and the percent variable`, () => {
      const plan = claudeLaunch(spec(TL), { sessionId: ID, model: "m", resume, limits });
      const args = claudeArgs(plan.args);
      expect(flag(args, "--autocompact")).toBe("250000");
      expect(args.indexOf("--autocompact")).toBeLessThan(args.indexOf("--disallowedTools"));
      expect(plan.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("80");
      expect(plan.args).toContain("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE");
    });
  }

  test("an Engineer with no limits has neither", () => {
    const plan = claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "m" });
    expect(plan.args).not.toContain("--autocompact");
    expect(plan.env).not.toHaveProperty("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE");
  });

  test("a caller's window or percent variable does not reach the session", () => {
    const env = {
      ...CALLER_ENV,
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1",
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "5",
    };
    const plan = claudeLaunch(spec(ENGINEER, { env }), { sessionId: ID, model: "m" });
    expect(plan.env).not.toHaveProperty("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    expect(plan.env).not.toHaveProperty("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE");
  });
});

describe("claude resume request", () => {
  test("is the start request with --resume in place of --session-id and the message last", () => {
    const start = claudeLaunch(spec(ENGINEER), { sessionId: ID, model: "m" });
    const resumed = claudeLaunch(spec(ENGINEER, { firstMessage: "go on" }), {
      sessionId: ID,
      model: "m",
      resume: true,
    });
    expect(resumed.unit).toBe(start.unit);
    expect(resumed.env).toEqual(start.env);
    const args = claudeArgs(resumed.args);
    expect(flag(args, "--resume")).toBe(ID);
    expect(args).not.toContain("--session-id");
    expect(flag(args, "--remote-control")).toBe("eng:A-1");
    expect(args.slice(-2)).toEqual(["--", "go on"]);
    const startArgs = claudeArgs(start.args);
    expect(flag(args, "--system-prompt-snapshot")).toBe("off");
    expect(startArgs).not.toContain("--system-prompt-snapshot");
    expect(args.slice(4, -1)).toEqual(startArgs.slice(2, -1));
  });
});

describe("denied tool names", () => {
  const deniedOf = (target: SessionTarget, deniedTools?: string[], resume = false) => {
    const args = claudeArgs(
      claudeLaunch(spec(target), {
        sessionId: ID,
        model: "m",
        resume,
        ...(deniedTools === undefined ? {} : { limits: { deniedTools } }),
      }).args,
    );
    return args.slice(args.indexOf("--disallowedTools") + 5, args.indexOf("--tools"));
  };

  test("each role has its default on start and on resume", () => {
    for (const resume of [false, true]) {
      expect(deniedOf({ role: "tl", project: "p1" }, undefined, resume)).toEqual(UNUSED);
      expect(deniedOf(ENGINEER, undefined, resume)).toEqual([...UNUSED, "Agent"]);
      expect(deniedOf(spec({ role: "em" }).target, undefined, resume)).toEqual([
        ...UNUSED_FOR_EM,
        "Agent",
      ]);
    }
  });

  const RULES = [
    "Bash(git push:*)",
    "Bash(gh pr create:*)",
    "Bash(gh pr merge:*)",
    "Bash(git config core.hooksPath:*)",
  ];

  /** The deny list of `target` under a machine config that holds `sessions`. */
  const deniedUnder = (sessions: unknown, target: SessionTarget) => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ sessions }));
    const loaded = loadConfig(path);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return [];
    const args = claudeArgs(
      claudeLaunch(spec(target), {
        sessionId: ID,
        model: "m",
        limits: launchLimits(loaded.value, target.role),
      }).args,
    );
    return args.slice(args.indexOf("--disallowedTools") + 1, args.indexOf("--tools"));
  };

  test("an Engineer list replaces the Engineer default and leaves the TL default", () => {
    const sessions = { engineer: { denied_tools: ["Artifact"] } };
    expect(deniedUnder(sessions, ENGINEER)).toEqual([...RULES, "Artifact"]);
    expect(deniedUnder(sessions, { role: "tl", project: "p1" })).toEqual([...RULES, ...UNUSED]);
  });

  test("an empty TL list denies no tool by name", () => {
    const sessions = { tl: { denied_tools: [] } };
    expect(deniedUnder(sessions, { role: "tl", project: "p1" })).toEqual(RULES);
    expect(deniedUnder(sessions, ENGINEER)).toEqual([...RULES, ...UNUSED, "Agent"]);
  });

  test("a name in the base rules or twice in the list appears once", () => {
    expect(disallowedTools("tl", { deniedTools: ["Skill", "Skill"] })).toEqual([
      ...disallowedTools().slice(0, 4),
      "Skill",
    ]);
  });
});
