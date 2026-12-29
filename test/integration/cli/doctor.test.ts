import { beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { buildHostBinary, exec, linkInto, PKG_VERSION, writeStubs } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { writeClaudePlugins } from "../../helpers/plugin.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const TOOLS = z.enum(["git", "gh", "claude", "codex", "shellcheck", "gitleaks"]).options;
const Presence = z.enum(["found", "missing", "broken"]);
const DoctorJson = z.strictObject({
  ok: z.boolean(),
  version: z.string(),
  binary_on_path: z.boolean(),
  tools: z.strictObject({
    git: Presence,
    gh: Presence,
    claude: Presence,
    codex: Presence,
    shellcheck: Presence,
    gitleaks: Presence,
  }),
  required_tools: z.array(z.string()),
  tool_failures: z.array(z.object({ check: z.string() })),
  claude_login: Presence,
  write_boundary: z.enum(["sandbox", "sandbox-missing", "path-deny-only"]),
  sandbox_host: z.looseObject({ ok: z.boolean() }),
  linger: z.enum(["ok", "fail", "skipped"]),
  memory_guard: z.enum(["ok", "fail", "could not check"]).optional(),
  memory_guard_detail: z.string().optional(),
  devd_binary: z.enum(["ok", "fail", "skipped"]),
  hooks_loaded: z.enum(["ok", "fail", "skipped"]),
  cores: z.number().int().positive(),
  suggested_slots: z.number().int().positive(),
  projects: z.record(z.string(), z.unknown()),
  not_set_up: z.array(z.string()),
  no_provider: z.array(z.string()),
});

const LOGGED_IN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai" });

let binary = "";

// Keep each case's directories until the file ends.
const own = () => lastingTempDir("devd-doctor-", () => {});

/** The compile, when this file is the first to ask for the binary. */
const COMPILE_MS = 120_000;
/** The longest one devd child may take; each test starts one. */
const CHILD_MS = 30_000;
/** One child, then time to end and reap it and remove the temp dirs. */
const BUDGET = CHILD_MS + 10_000;
/** Two children one after the other, then cleanup. */
const TWO_RUNS_BUDGET = 2 * CHILD_MS + 10_000;

beforeAll(async () => {
  binary = await buildHostBinary();
}, COMPILE_MS + 10_000);

/**
 * A PATH holding devd and the given tools, and nothing else. The claude stub answers
 * `claude auth status` with `auth` and records its arguments and environment. For
 * `claude --version` it runs `version`, a shell command, and records nothing.
 */
function fakePath(
  tools: readonly string[],
  auth = LOGGED_IN,
  version = "echo 2.1.0",
): { path: string; markers: string } {
  const root = own();
  const bin = join(root, "bin");
  const markers = join(root, "markers");
  mkdirSync(markers);
  writeStubs(
    bin,
    tools.filter((t) => t !== "claude"),
    markers,
  );
  if (tools.includes("claude")) {
    const stub = join(bin, "claude");
    writeFileSync(
      stub,
      // Shell builtins only: the PATH holds nothing but the stubs.
      `#!/bin/sh\nif [ "$1" = --version ]; then ${version}; exit $?; fi\nprintf '%s\\n' "$*" > "${markers}/claude.args"\nexport -p > "${markers}/claude.env"\nprintf '%s\\n' '${auth}'\n`,
    );
    chmodSync(stub, 0o755);
  }
  linkInto(bin, "devd", binary);
  return { path: bin, markers };
}

/** A HOME where the devd-next plugin is installed and enabled, as `install.sh` leaves it. */
function pluginHome(): string {
  const home = own();
  writeClaudePlugins(home);
  return home;
}

async function doctor(
  path: string,
  extraEnv: Record<string, string> = {},
  opts: { home?: string } = {},
) {
  const res = await exec({
    cmd: binary,
    args: ["doctor", "--json"],
    purpose: "test: devd doctor",
    timeoutMs: CHILD_MS,
    env: childEnv(opts.home ?? pluginHome(), { PATH: path, ...extraEnv }),
  });
  return { code: res.exitCode, json: DoctorJson.parse(JSON.parse(res.stdout)) };
}

// Avoid launching dozens of doctor processes together on a small CI host.
// hygiene-allow heavy-concurrent: buildHostBinary only reads the binary the gate built once; this file compiles nothing, and each case has its own directories and child.
describe.concurrent("compiled binary", () => {
  test(
    "--version prints the version baked in from package.json and the build date",
    async () => {
      const res = await exec({
        cmd: binary,
        args: ["--version"],
        purpose: "test: version",
        timeoutMs: CHILD_MS,
        env: childEnv(own()),
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toMatch(
        new RegExp(`^${PKG_VERSION.replaceAll(".", "\\.")}\\nbuilt: \\d{4}-\\d{2}-\\d{2}\\n$`),
      );
    },
    BUDGET,
  );

  test(
    "doctor --json prints the fields and exits 0 with all six tools, and claude's only other call is auth status",
    async () => {
      const { path, markers } = fakePath(TOOLS);
      const { code, json } = await doctor(path);
      expect(json).toEqual({
        ok: true,
        not_set_up: ["GCE", "Tailscale", "plugin"],
        version: PKG_VERSION,
        binary_on_path: true,
        tools: {
          git: "found",
          gh: "found",
          claude: "found",
          codex: "found",
          shellcheck: "found",
          gitleaks: "found",
        },
        required_tools: ["git", "gh", "claude", "shellcheck", "gitleaks"],
        tool_failures: [],
        claude_login: "found",
        write_boundary: "path-deny-only",
        // The real probe looks at the host, so only the shape is fixed.
        sandbox_host: expect.anything(),
        // The fake PATH holds no loginctl, so the linger check is skipped.
        linger: "skipped",
        // The memory guard check runs on Linux only. The fake PATH holds no systemctl, so
        // it cannot read the earlyoom state and says so.
        ...(process.platform === "linux"
          ? { memory_guard: "could not check", memory_guard_detail: expect.any(String) }
          : {}),
        // The unit check of the devd binary runs on Linux only; elsewhere doctor skips it.
        devd_binary: process.platform === "linux" ? "ok" : "skipped",
        hooks_loaded: "ok",
        cores: expect.any(Number),
        suggested_slots: expect.any(Number),
        projects: {},
        no_provider: [],
      });
      expect(code).toBe(0);
      expect(readdirSync(markers).sort()).toEqual(["claude.args", "claude.env"]);
      expect(readFileSync(join(markers, "claude.args"), "utf8")).toBe("auth status --json\n");
    },
    BUDGET,
  );

  for (const [label, auth] of [
    ["logged out", JSON.stringify({ loggedIn: false })],
    ["an API key login", JSON.stringify({ loggedIn: true, authMethod: "apiKey" })],
    ["output that is not JSON", "not json"],
  ]) {
    test(
      `doctor fails when the claude.ai login is missing: ${label}`,
      async () => {
        const { path } = fakePath(TOOLS, auth);
        const { code, json } = await doctor(path);
        expect(code).toBe(1);
        expect(json.ok).toBe(false);
        expect(json.claude_login).toBe("missing");
      },
      BUDGET,
    );
  }

  test(
    "doctor's auth status call never gets the caller's credential variables",
    async () => {
      const { path, markers } = fakePath(TOOLS);
      const creds = {
        ANTHROPIC_BASE_URL: "https://proxy.invalid",
        ANTHROPIC_AUTH_TOKEN: "auth-token-value",
        ANTHROPIC_API_KEY: "api-key-value",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-token-value",
      };
      expect((await doctor(path, creds)).code).toBe(0);
      const env = readFileSync(join(markers, "claude.env"), "utf8");
      expect(env).toContain("PATH=");
      for (const name of Object.keys(creds)) expect(env).not.toContain(name);
    },
    BUDGET,
  );

  test(
    "a claude that prints a version and exits 0 is found",
    async () => {
      const { path } = fakePath(TOOLS, LOGGED_IN, "echo 2.1.0");
      const { code, json } = await doctor(path);
      expect(json.tools.claude).toBe("found");
      expect(json.ok).toBe(true);
      expect(code).toBe(0);
    },
    BUDGET,
  );

  for (const { label, version } of [
    { label: "exits 1 on --version", version: "echo 2.1.0 >&2; exit 1" },
    { label: "exits 0 but prints no version", version: "exit 0" },
    { label: "exits 0 but prints no version number", version: "echo wrapper" },
  ]) {
    test(
      `a claude that ${label} is broken, and so is the login check`,
      async () => {
        const { path, markers } = fakePath(TOOLS, LOGGED_IN, version);
        const { code, json } = await doctor(path);
        expect(json.tools.claude).toBe("broken");
        expect(json.ok).toBe(false);
        expect(code).toBe(1);
        expect(readdirSync(markers).filter((m) => m.startsWith("claude"))).toEqual([]);
      },
      BUDGET,
    );
  }

  test(
    "without claude on PATH the login is missing and nothing is started",
    async () => {
      const { path, markers } = fakePath(TOOLS.filter((t) => t !== "claude"));
      const { code, json } = await doctor(path);
      expect(code).toBe(1);
      expect(json.claude_login).toBe("missing");
      expect(readdirSync(markers)).toEqual([]);
    },
    BUDGET,
  );

  for (const missing of TOOLS) {
    test(
      `doctor --json with a PATH that lacks only ${missing} ${missing === "codex" ? "exits 0 (review_tool is claude)" : "exits 1"} and names it missing`,
      async () => {
        const { path } = fakePath(TOOLS.filter((t) => t !== missing));
        const { code, json } = await doctor(path);
        // Without review_tool in the config, only the other five tools are required.
        expect(code).toBe(missing === "codex" ? 0 : 1);
        expect(json.ok).toBe(missing === "codex");
        expect(json.binary_on_path).toBe(true);
        for (const t of TOOLS) expect(json.tools[t]).toBe(t === missing ? "missing" : "found");
      },
      BUDGET,
    );
  }

  test(
    "doctor --json without devd on PATH exits 1 with binary_on_path false",
    async () => {
      const root = own();
      const markers = join(root, "m");
      mkdirSync(markers);
      writeStubs(join(root, "bin"), TOOLS, markers);
      const { code, json } = await doctor(join(root, "bin"));
      expect(code).toBe(1);
      expect(json.binary_on_path).toBe(false);
      expect(json.ok).toBe(false);
    },
    BUDGET,
  );

  test(
    "doctor without --json prints a readable report",
    async () => {
      const { path } = fakePath(["git", "gh", "claude"]);
      const res = await exec({
        cmd: binary,
        args: ["doctor"],
        purpose: "test: doctor text",
        timeoutMs: CHILD_MS,
        env: childEnv(pluginHome(), { PATH: path }),
      });
      expect(res.exitCode).toBe(1);
      expect(res.stdout).not.toContain("codex");
      expect(res.stdout).toContain("ok   git found");
      expect(res.stdout).toContain("ok   claude login (claude.ai)");
      // The Bash sandbox check did not pass, so doctor says what the boundary is instead.
      expect(res.stdout).toContain(
        "note write boundary: Edit and Write path deny only (the Bash sandbox check did not pass)",
      );
    },
    BUDGET,
  );

  describe("--review-model", () => {
    /**
     * A fixture with a counting `codex` stub in front of the other stubs. In mode `ok` it
     * answers with one `codex exec --json` agent message; in mode `refuse` it prints a
     * `model_not_found` error event and exits 1. Both modes record the arguments.
     */
    function probeFixture(mode: "ok" | "refuse", config: Record<string, unknown>) {
      const { path } = fakePath(TOOLS);
      const tmp = own();
      const count = join(tmp, "count");
      const args = join(tmp, "args");
      const answer =
        mode === "ok"
          ? `printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'`
          : `printf '%s\\n' '{"type":"error","message":"HTTP 400 model_not_found"}'; exit 1`;
      const stub = join(path, "codex");
      rmSync(stub);
      writeFileSync(
        stub,
        `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.0.0; exit 0; fi\necho started >> "${count}"\nprintf '%s\\n' "$*" > "${args}"\ncat > /dev/null\n${answer}\n`,
      );
      chmodSync(stub, 0o755);
      const home = pluginHome();
      const devdHome = join(tmp, "devd-home");
      mkdirSync(devdHome);
      writeFileSync(join(devdHome, "config.json"), JSON.stringify(config));
      const run = (...flags: string[]) =>
        exec({
          cmd: binary,
          args: ["doctor", ...flags],
          purpose: "test: devd doctor review model",
          timeoutMs: CHILD_MS,
          env: childEnv(home, { PATH: path, DEVD_HOME: devdHome }),
        });
      const starts = () =>
        existsSync(count) ? readFileSync(count, "utf8").split("\n").filter(Boolean).length : 0;
      return { run, starts, args: () => readFileSync(args, "utf8") };
    }
    const CODEX = { review_tool: "codex", review_model: "probe-model-a" };

    test(
      "plain doctor, with or without --json, makes no model request",
      async () => {
        const f = probeFixture("ok", CODEX);
        const json = await f.run("--json");
        const text = await f.run();
        expect(json.stdout).not.toContain("review_model_probe");
        expect(text.stdout).not.toContain("review model");
        expect(f.starts()).toBe(0);
      },
      TWO_RUNS_BUDGET,
    );

    test(
      "the flag makes one request and reports the tool and model",
      async () => {
        const f = probeFixture("ok", CODEX);
        const res = await f.run("--review-model", "--json");
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(res.stdout).review_model_probe).toMatchObject({
          ok: true,
          tool: "codex",
          model: "probe-model-a",
        });
        expect(f.starts()).toBe(1);
        expect(f.args()).toContain("-m probe-model-a");
      },
      BUDGET,
    );

    test(
      "a refused route fails doctor with the provider's text, one request per run",
      async () => {
        const f = probeFixture("refuse", CODEX);
        const text = await f.run("--review-model");
        const json = await f.run("--review-model", "--json");
        expect(text.exitCode).toBe(1);
        expect(json.exitCode).toBe(1);
        const line = text.stdout
          .split("\n")
          .find((l) => l.startsWith("FAIL review model codex:probe-model-a"));
        expect(line).toContain("model_not_found");
        const probe = JSON.parse(json.stdout).review_model_probe;
        expect(probe.ok).toBe(false);
        expect(probe.result).toContain("model_not_found");
        expect(JSON.parse(json.stdout).ok).toBe(false);
        expect(f.starts()).toBe(2);
      },
      TWO_RUNS_BUDGET,
    );

    test(
      "a route with no probe makes no call",
      async () => {
        const f = probeFixture("ok", {
          reviewers: { spec: [{ tool: "openrouter", model: "probe-model-b" }] },
        });
        const res = await f.run("--review-model", "--json");
        expect(JSON.parse(res.stdout).review_model_probe.result).toStartWith(
          "not probed: openrouter",
        );
        expect(f.starts()).toBe(0);
      },
      BUDGET,
    );
  });
});
