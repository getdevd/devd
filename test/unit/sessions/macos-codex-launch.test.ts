import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { probeMacos } from "../../../src/sessions/macos/probe.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef, SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const NATIVE = "7f1d6c52-0a54-4c52-9c63-0f4b0d3b8a11";
const CODEX: SessionTarget = {
  role: "engineer",
  card: LinearId.parse("A-1"),
  model: "gpt-x",
  launch: { runner: "codex", provider: "openai" },
};

const out = (exitCode: number, stdout = "", stderr = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  });

const HOOK_EVENTS = {
  preToolUse: "codex-pre-tool",
  sessionStart: "codex-session-start",
  userPromptSubmit: "codex-prompt-submit",
  stop: "codex-stop",
};

/** The `hooks/list` reply of a Codex that trusts every devd hook of `home`. */
const trustedReply = (home: string) =>
  `${JSON.stringify({
    id: 2,
    result: {
      data: [
        {
          errors: [],
          hooks: Object.entries(HOOK_EVENTS).map(([eventName, verb]) => ({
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

/** What the fake machine answers: ps, tmux and the three Codex calls of the launch check. */
function answer(req: RunRequest, codexHome: string, leak: boolean): Result<RunOutput, RunError> {
  const args = req.args ?? [];
  if (req.cmd === "ps") return out(0);
  if (args[2] === "display-message") return out(1, "", "no server running on /s");
  if (req.cmd !== "codex") return out(0);
  if (args.includes("app-server")) return out(0, trustedReply(codexHome));
  // The probe of a write outside the roots: the sandbox denies it unless the test says so.
  if (args[0] === "sandbox" && args.at(-3) === "-c" && args.at(-2)?.startsWith("echo x")) {
    if (leak) writeFileSync(args[args.length - 1] ?? "", "x");
    return out(leak ? 0 : 1);
  }
  return out(0);
}

type Options = { leak?: boolean; hq?: boolean; target?: SessionTarget };

function setup(opts: Options = {}) {
  const home = tempDir();
  const codexHome = join(home, "codex");
  mkdirSync(codexHome, { mode: 0o700 });
  const bin = tempDir();
  writeFileSync(join(bin, "srt"), "#!/bin/sh\n", { mode: 0o755 });
  const worktree = tempDir();
  const role = join(home, "engineer.md");
  writeFileSync(role, "You are the Engineer.\n");
  const clock = new FakeClock(0);
  const requests: RunRequest[] = [];
  const lockDir = join(home, "locks");
  const privateDir = join(home, "private");
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "m",
    env: { HOME: home },
    engineerSandbox: { allowedHosts: [] },
    ...(opts.hq === true ? { hq: "hq" } : { codexHome }),
    prepareGit: async (_lock, sessionId) => {
      mkdirSync(privateDir, { recursive: true });
      return ok({ bin: join(lockDir, `codex-git-${sessionId}`), directory: privateDir });
    },
    reconcile: async () => ok("equal"),
    headHoldsSubmodule: async () => ok(false),
    exec: async (req) => {
      requests.push(req);
      return answer(req, codexHome, opts.leak === true);
    },
  });
  const spec: SessionSpec = {
    target: opts.target ?? CODEX,
    cwd: worktree,
    rolePromptFile: role,
    firstMessage: "Start card A-1.",
    sessionId: ID,
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    tools: { mcpServers: {}, allowedTools: [] },
  };
  return { runner, requests, spec, lockDir, privateDir, worktree, home };
}

const launchOf = (requests: readonly RunRequest[]) => {
  const r = requests.find((x) => x.args?.includes("new-session"));
  // The launch runs through `sh -c 'exec tmux ...'` when a log is kept.
  return r === undefined ? undefined : { ...r, words: (r.args ?? []).join(" ") };
};
const tmuxLaunches = (requests: readonly RunRequest[]) =>
  requests.filter((x) => x.args?.includes("new-session"));

// The plan that the base commit builds for the Linux launch, recorded once.
const BASE_LINUX_PLAN: unknown = {
  cmd: "systemd-run",
  args: [
    "--user",
    "--unit",
    "devd-session-0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
    "--description",
    "devd session eng:A-1",
    "--collect",
    "--quiet",
    "--property=Type=forking",
    "--slice=devd-work.slice",
    "--property=MemoryHigh=40%",
    "--property=MemoryMax=50%",
    "--property=MemorySwapMax=0",
    "--property=OOMPolicy=stop",
    "--property=OOMScoreAdjust=500",
    "--working-directory",
    "/repo/wt",
    "--setenv",
    "HOME",
    "--setenv",
    "PATH",
    "--setenv",
    "XDG_RUNTIME_DIR",
    "--setenv",
    "DISABLE_AUTOUPDATER",
    "--setenv",
    "GIT_CONFIG_KEY_0",
    "--setenv",
    "GIT_CONFIG_VALUE_0",
    "--setenv",
    "GIT_CONFIG_COUNT",
    "--setenv",
    "DEVD_SESSION_ID",
    "--setenv",
    "DEVD_ROLE",
    "--setenv",
    "DEVD_CARD",
    "--setenv",
    "DEVD_WORKTREE",
    "--setenv",
    "COMPOSE_PROJECT_NAME",
    "--setenv",
    "DEVD_CODEX_ENGINEER",
    "--",
    "tmux",
    "-L",
    "devd-0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
    "new-session",
    "-d",
    "-s",
    "devd-0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
    "-c",
    "/repo/wt",
    "--",
    "sh",
    "-c",
    'DEVD_EF="$$HOME/.devd/engineer.env"\nDEVD_NL=\'\n\'\nDEVD_EK=$$(awk \'BEGIN { for (k in ENVIRON) print k }\') || DEVD_EK=\ncase $$(ls -ld "$$DEVD_EF" 2>/dev/null) in\n-????w*|-???????w*) ;;\n-*) if [ -n "$$DEVD_EK" ] && [ -O "$$DEVD_EF" ] && [ -r "$$DEVD_EF" ]; then\nwhile IFS= read -r DEVD_EL || [ -n "$$DEVD_EL" ]; do\ncase $$DEVD_EL in \'export \'*) DEVD_EL=$${DEVD_EL#export } ;; esac\ncase $$DEVD_EL in \'#\'*) continue ;; *=*) ;; *) continue ;; esac\nDEVD_EN=$${DEVD_EL%%=*}\nDEVD_EL=$${DEVD_EL#*=}\ncase $$DEVD_EN in \'\'|[!A-Za-z_]*|*[!A-Za-z0-9_]*|DEVD_*|ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|PATH|HOME|USER|TERM|TZ|CLAUDE_CONFIG_DIR|XDG_RUNTIME_DIR|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|XDG_STATE_HOME|LANG|LANGUAGE|LC_ALL|LC_CTYPE|LC_MESSAGES|LC_COLLATE|LC_TIME|LC_NUMERIC|LC_MONETARY|DISABLE_AUTOUPDATER|CLAUDE_CODE_EFFORT_LEVEL|CLAUDE_CODE_ALWAYS_ENABLE_EFFORT|COMPOSE_PROJECT_NAME) continue ;; esac\ncase $$DEVD_NL$$DEVD_EK$$DEVD_NL in *"$$DEVD_NL$$DEVD_EN$$DEVD_NL"*) continue ;; esac\nDEVD_ET=$$( (export "$$DEVD_EN=$$DEVD_EL" && awk -v n="$$DEVD_EN" \'BEGIN { print ENVIRON[n] }\') 2>/dev/null; echo x)\n[ "$$DEVD_ET" = "$$DEVD_EL$$DEVD_NL"x ] || continue\nexport "$$DEVD_EN=$$DEVD_EL"\ndone < "$$DEVD_EF"\nfi ;;\nesac\nexec "$$@"',
    "devd-engineer-env",
    "env",
    "-u",
    "ANTHROPIC_BASE_URL",
    "-u",
    "ANTHROPIC_AUTH_TOKEN",
    "-u",
    "ANTHROPIC_API_KEY",
    "-u",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "-u",
    "TMUX",
    "-u",
    "TMUX_PANE",
    "-u",
    "DEVD_VERIFIER_STAGING_SECRET_FILE",
    "-u",
    "DEVD_VERIFIER_STAGING_PROOF_TOOLS",
    "-u",
    "DEVD_CODEX_VERIFIER",
    "-u",
    "OPENAI_API_KEY",
    "-u",
    "CODEX_API_KEY",
    "-u",
    "CODEX_ACCESS_TOKEN",
    "-u",
    "OPENAI_BASE_URL",
    "-u",
    "CODEX_HOME",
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
    "gpt-x",
    "-c",
    'developer_instructions="role"',
    "--",
    "Start.",
  ],
  env: {
    HOME: "/home/u",
    PATH: "/home/u/.local/bin:/usr/bin",
    XDG_RUNTIME_DIR: "/run/user/7",
    DISABLE_AUTOUPDATER: "1",
    GIT_CONFIG_KEY_0: "init.templateDir",
    GIT_CONFIG_VALUE_0: "/home/u/.devd/git-template/A-1",
    GIT_CONFIG_COUNT: "1",
    DEVD_SESSION_ID: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
    DEVD_ROLE: "engineer",
    DEVD_CARD: "A-1",
    DEVD_WORKTREE: "/repo/wt",
    COMPOSE_PROJECT_NAME: "a-1",
    DEVD_CODEX_ENGINEER: "1",
  },
  unit: "devd-session-0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
};

describe("Codex Engineer on a standalone macOS install", () => {
  test("the module exposes the Codex check", async () => {
    const mod = await import("../../../src/sessions/claude/runner.ts").catch(() => null);
    expect(mod?.checkCodexLaunch).toBeDefined();
  });

  test("start asks tmux for a devd relay that runs codex in the restricted profile", async () => {
    const s = setup();
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.runtime).toBe("codex");
    const launch = launchOf(s.requests);
    expect(launch).toBeDefined();
    const wrapper = join(s.lockDir, `codex-git-${ID}`);
    expect(launch?.words).toContain(`devd relay --path-prefix ${wrapper} -- codex`);
    expect(launch?.words).toContain("--model gpt-x");
    expect(launch?.words).toContain('default_permissions="devd_engineer"');
    expect(launch?.words).not.toContain("systemd-run");
    expect(launch?.words).toContain(`${JSON.stringify(join(s.worktree, ".git"))}="read"`);
  });

  test("the launch registers its pid before it runs codex", async () => {
    const s = setup();
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    const words = launchOf(s.requests)?.words ?? "";
    expect(words).toContain("devd-register");
    expect(words).toContain("exec env");
    expect(words.indexOf("devd-register")).toBeLessThan(words.indexOf("devd relay"));
  });

  test("the sandbox is probed with the launch settings and the outside folder is left empty", async () => {
    const s = setup();
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    const probes = s.requests.filter((r) => r.cmd === "codex" && r.args?.[0] === "sandbox");
    expect(probes).toHaveLength(2);
    const outside = probes[1]?.args?.at(-1) ?? "";
    expect(outside.startsWith(s.worktree)).toBe(false);
    expect(existsSync(outside)).toBe(false);
    for (const p of probes)
      expect(p.args).toContain(`permissions.devd_engineer.network.enabled=false`);
  });

  test("a resume passes the native conversation id", async () => {
    const s = setup();
    const ref: SessionRef = {
      sessionId: ID,
      name: "eng:A-1",
      runtime: "codex",
      handle: `devd-${ID}`,
      nativeSessionId: NATIVE,
    };
    expect((await s.runner.resume(ref, s.spec)).ok).toBe(true);
    expect(launchOf(s.requests)?.words).toContain(`resume ${NATIVE}`);
  });

  test("a resume without a native conversation id is refused and starts nothing", async () => {
    const s = setup();
    const ref: SessionRef = {
      sessionId: ID,
      name: "eng:A-1",
      runtime: "codex",
      handle: `devd-${ID}`,
    };
    const res = await s.runner.resume(ref, s.spec);
    expect(res.ok).toBe(false);
    expect(tmuxLaunches(s.requests)).toEqual([]);
  });

  test("a sandbox that lets a write outside succeed refuses the start", async () => {
    const s = setup({ leak: true });
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.detail).toContain("outside");
    expect(tmuxLaunches(s.requests)).toEqual([]);
  });

  test("a Mac with an hq block refuses a Codex start", async () => {
    const s = setup({ hq: true });
    const res = await s.runner.start(s.spec);
    expect(res.ok).toBe(false);
    expect(tmuxLaunches(s.requests)).toEqual([]);
  });
});

describe("Linux launch is unchanged", () => {
  test("the whole systemd-run plan equals the one recorded from the base commit", async () => {
    const { codexLaunch } = await import("../../../src/sessions/codex/launch.ts");
    const spec: SessionSpec = {
      target: CODEX,
      cwd: "/repo/wt",
      rolePromptFile: "/roles/engineer.md",
      firstMessage: "Start.",
      sessionId: ID,
      env: { HOME: "/home/u", PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/7" },
      tools: { mcpServers: {}, allowedTools: [] },
    };
    const plan = codexLaunch(spec, {
      sessionId: ID,
      model: "gpt-x",
      roleInstructions: "role",
      platform: "linux",
    });
    // The fixture is the output of codexLaunch at the base commit for the same input.
    const recorded = BASE_LINUX_PLAN;
    expect(JSON.parse(JSON.stringify(plan))).toEqual(recorded);
  });
});

describe("the launch files and the strict probe", () => {
  test("the role text and the first message are written to the launch files", async () => {
    const s = setup();
    expect((await s.runner.start(s.spec)).ok).toBe(true);
    const words = launchOf(s.requests)?.words ?? "";
    const instructions = join(s.lockDir, `instructions-${ID}`);
    const message = join(s.lockDir, `message-${ID}`);
    expect(words).toContain(`devd-files ${instructions} ${message} devd relay`);
    expect(readFileSync(instructions, "utf8")).toContain("You are the Engineer.");
    expect(readFileSync(message, "utf8")).toBe("Start card A-1.");
  });

  const SECRET = "ab".repeat(32);
  const START = "Mon Jan  5 10:00:00 2026";
  const probe = async (line: string, pane = "4242 0") => {
    const s = setup();
    mkdirSync(s.lockDir, { recursive: true });
    const hash = hashSessionSecret(SECRET);
    writeFileSync(join(s.lockDir, `members-${ID}-${hash}`), `4242 ${START}\n`);
    const exec = async (req: RunRequest) => (req.cmd === "ps" ? out(0, `${line}\n`) : out(0, pane));
    const clock = new FakeClock(0);
    return probeMacos(
      {
        sessionId: ID,
        name: "eng:A-1",
        runtime: "codex",
        handle: `devd-${ID}`,
        startedAtMs: 1,
        attemptHash: hash,
      },
      { clock, logger: new MemoryLogger(clock), lockDir: s.lockDir, env: {}, exec },
      // hygiene-allow real-deadline: the exec is a fake that answers at once; the limit never runs.
      { timeoutMs: 5000 },
    );
  };
  const env = (id: string, secret: string) =>
    `${START} codex --model gpt-x DEVD_SESSION_ID=${id} DEVD_SESSION_SECRET=${secret}`;

  test("accepts a codex session with the exact attempt identity", async () => {
    const res = await probe(env(ID, SECRET));
    expect(res.ok && res.value).toBe(true);
  });

  test("rejects another session id, another secret and a dead pane", async () => {
    const other = "cd".repeat(32);
    const wrongId = await probe(env("11111111-2222-4333-8444-555555555555", SECRET));
    const wrongSecret = await probe(env(ID, other));
    const dead = await probe(env(ID, SECRET), "4242 1");
    expect(wrongId.ok && wrongId.value).toBe(false);
    expect(wrongSecret.ok && wrongSecret.value).toBe(false);
    expect(dead.ok && dead.value).toBe(false);
  });
});
