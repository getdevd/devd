/**
 * scripts/install.sh against a fixture release directory, before any release exists.
 *
 * Only the full install compiles the real binary (shared by the run, see
 * buildHostBinary): it runs the installed devd and its hooks. Every other case uses a
 * tiny executable that only answers --version, so no case copies, hashes or tampers
 * with a large file. The install with the real claude CLI is not part of `bun test`:
 * see test/live/real-claude-install.live.ts (bun run test:live:claude).
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MIGRATIONS } from "../../../src/core/store.ts";
import { buildHostBinary, exec, linkInto, PKG_VERSION, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import {
  asset,
  INSTALL_MS,
  install,
  type Machine,
  machine,
  SH_MS,
  sh,
  smallBinary,
  toolsRelease,
} from "../../helpers/install-machine.ts";
import { pluginHookCommands } from "../../helpers/plugin.ts";

import { waitForFile, withDeadline } from "../../helpers/race.ts";
import { shellClock } from "../../helpers/shell-clock.ts";
import { lastingTempDir, tempDir } from "../../helpers/tmp.ts";

const FORBIDDEN = ["brew", "python", "python3", "jq", "node"];

/** The compile in beforeAll, when this file is the first to ask for the binary. */
const COMPILE_MS = 120_000;
/** Time to end and reap a child and remove temp dirs after a failure. */
const CLEANUP_MS = 10_000;
/** How long install.sh may take to answer once its clock passed the limit: a bound on a failure only. */
const ANSWER_MS = 10_000;
/** Ends the stub the test started, which shares install.sh's process group: only the stub itself. */
function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}
/** The most hook commands the full install runs; the budget below counts on it. */
const MAX_HOOKS = 8;

/** One install.sh run plus cleanup: the budget of a case with the small binary. */
const SMALL_BUDGET = INSTALL_MS + CLEANUP_MS;
/**
 * A case that builds the stub tool archives (two tar calls), installs, then runs up to
 * two shell commands on the result.
 */
const TOOLS_BUDGET = 4 * SH_MS + INSTALL_MS + CLEANUP_MS;
/** A case that also makes a fifo first, a shell-sized call. */
const FIFO_BUDGET = SH_MS + SMALL_BUDGET;
/** Where the machine helper finds system tools, never the PATH this process inherited. */
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
/** Compile, install, then `command -v`, `--version`, each hook and one refused event. */
const FULL_BUDGET = INSTALL_MS + (MAX_HOOKS + 3) * SH_MS + CLEANUP_MS;

/**
 * Replaces the machine's claude stub. `--version` runs `version`, a shell command, and is
 * not logged; every other call is appended to the machine's claude log.
 */
function claudeStub(env: Machine, version: string, failing: readonly string[] = []): void {
  // A call whose first two words are in `failing` is logged, then exits 1.
  const fails = failing.map((f) => `    "${f}") exit 1 ;;\n`).join("");
  writeFileSync(
    join(env.bin, "claude"),
    `#!/bin/sh\nif [ "$1" = --version ]; then ${version}; exit $?; fi\nprintf '%s\\n' "$*" >> "${env.claudeLog}"\ncase "$1 $2" in\n${fails}    "plugin list") if [ -f "${env.root}/plugin-text" ]; then cat "${env.root}/plugin-text"; elif [ -f "${env.root}/plugin-version" ]; then printf 'Installed plugins:\\n\\n  ❯ devd-next@devd-next\\n    Version: %s\\n    Scope: user\\n    Status: ✔ enabled\\n' "$(cat "${env.root}/plugin-version")"; else echo 'No plugins installed.'; fi ;;\n    "plugin install"|"plugin update") echo "${PKG_VERSION}" > "${env.root}/plugin-version" ;;\nesac\nexit 0\n`,
    { mode: 0o755 },
  );
}

/** The calls the claude stub of `env` logged, one string per call. */
function claudeCalls(env: Machine): string[] {
  return readFileSync(env.claudeLog, "utf8").split("\n").filter(Boolean);
}

/** install.sh with its stderr kept apart, for the cases that check the exact message. */
async function installSplit(
  env: Machine,
  versionOrEnv: string | Record<string, string> = PKG_VERSION,
  more: Record<string, string> = {},
) {
  const version = typeof versionOrEnv === "string" ? versionOrEnv : PKG_VERSION;
  const extraEnv = typeof versionOrEnv === "string" ? more : versionOrEnv;
  const res = await exec({
    cmd: join(env.bin, "bash"),
    args: [join(REPO_ROOT, "scripts/install.sh"), version],
    purpose: "test: install.sh",
    timeoutMs: INSTALL_MS,
    env: childEnv(env.home, {
      PATH: env.bin,
      DEVD_RELEASE_BASE_URL: env.baseUrl,
      DEVD_RELEASE_REPO: "example-handle2/devd-next",
      DEVD_SYSTEM_LINK: join(env.root, "no-system-link", "devd"),
      DEVD_SKIP_SYSTEM_LINK: "1",
      ...extraEnv,
    }),
  });
  return { code: res.exitCode, stderr: res.stderr };
}

/**
 * A machine in a directory kept until the file ends. The cases that wait on a real
 * deadline run at once; the end of one test removes the plain temp dirs of the others.
 */
function ownMachine(version: string, binary: string): Machine {
  return machine(
    version,
    binary,
    false,
    true,
    lastingTempDir("devd-install-", () => {}),
  );
}

const NO_CLI_MESSAGE =
  "install.sh: the Claude CLI is not installed; run: npm i -g @anthropic-ai/claude-code";

beforeAll(async () => {
  await buildHostBinary();
}, COMPILE_MS + CLEANUP_MS);

describe("install.sh with a fixture release", () => {
  test("the minimal PATH has no Homebrew, Python or jq", () => {
    const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
    for (const tool of FORBIDDEN) expect(Bun.which(tool, { PATH: env.bin })).toBeNull();
  });

  test(
    "an unset release repo installs from getdevd/devd, and a set one wins",
    async () => {
      const text = readFileSync(join(REPO_ROOT, "scripts/install.sh"), "utf8");
      expect(text).toContain("DEVD_RELEASE_REPO:-getdevd/devd");
      expect(text).not.toContain("DEVD_RELEASE_REPO is not set");
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      const res = await installSplit(env, { DEVD_RELEASE_REPO: "" });
      expect(res.code).toBe(0);
      expect(claudeCalls(env).join("\n")).toContain(`getdevd/devd#v${PKG_VERSION}`);
    },
    SMALL_BUDGET,
  );

  for (const { label, version } of [
    { label: "exits 1 on --version", version: "exit 1" },
    { label: "prints no version", version: "exit 0" },
  ]) {
    test(
      `a claude that ${label} stops install.sh before the plugin, with the binary in place`,
      async () => {
        const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
        claudeStub(env, version);
        const res = await installSplit(env);
        expect(res.code).not.toBe(0);
        expect(res.stderr).toBe(`${NO_CLI_MESSAGE}\n`);
        const installed = join(env.home, ".devd", "bin", PKG_VERSION, "devd");
        expect(existsSync(installed)).toBe(true);
        expect(realpathSync(join(env.home, ".local", "bin", "devd"))).toBe(realpathSync(installed));
        expect(existsSync(env.claudeLog)).toBe(false);
      },
      SMALL_BUDGET,
    );
  }

  // This case runs beside the ones that wait on a real deadline (below), each in a
  // machine of its own. The binary is built in beforeAll, so no case compiles, and the
  // others only wait.
  // hygiene-allow heavy-concurrent: the binary is built before any case starts; the cases only wait or install.
  test.concurrent(
    "installs the binary, links it, installs the plugin, and the hooks resolve to it",
    async () => {
      const env = ownMachine(PKG_VERSION, await buildHostBinary());
      claudeStub(env, "echo 2.1.0");
      const { code, output } = await install(env, PKG_VERSION);
      expect(output).not.toContain("install.sh:");
      expect(code).toBe(0);

      const installed = join(env.home, ".devd", "bin", PKG_VERSION, "devd");
      const link = join(env.home, ".local", "bin", "devd");
      expect(existsSync(installed)).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(installed));

      expect(readFileSync(env.claudeLog, "utf8").split("\n")).toEqual([
        "plugin uninstall devd@devd-next",
        "plugin list",
        "plugin marketplace list",
        `plugin marketplace add example-handle2/devd-next#v${PKG_VERSION}`,
        "plugin list",
        "plugin install devd-next@devd-next",
        "plugin list",
        "",
      ]);

      const found = await sh(env, "command -v devd");
      expect(found.stdout.trim()).toBe(link);

      const version = await sh(env, "devd --version");
      expect(version.stdout).toMatch(
        new RegExp(`^${PKG_VERSION.replaceAll(".", "\\.")}\\nbuilt: \\d{4}-\\d{2}-\\d{2}\\n$`),
      );

      const hooks = pluginHookCommands(join(REPO_ROOT, "plugin"));
      expect(hooks.length).toBeGreaterThan(0);
      expect(hooks.length).toBeLessThanOrEqual(MAX_HOOKS);
      // The hooks are separate calls of the installed devd: they run at once.
      const runs = hooks.map(async ({ command }) => ({ command, res: await sh(env, command) }));
      // Each call has its own deadline; the test waits for all of them, even after a failure.
      const ran = await Promise.all(runs).finally(() => Promise.allSettled(runs));
      for (const { command, res } of ran) {
        expect({ command, code: res.exitCode, stderr: res.stderr }).toEqual({
          command,
          code: 0,
          stderr: "",
        });
      }
      // The same PATH reaches the real binary: an unknown event is refused, not ignored.
      expect((await sh(env, "devd hook NotAnEvent")).exitCode).toBe(2);
    },
    FULL_BUDGET,
  );

  /**
   * Runs install.sh against a claude that hangs on --version, on a fake clock. The test
   * waits until the claude stub has started (it records its pid), then moves the clock past
   * the deadline: install.sh must stop the stub and refuse. `claude` is the stub's shell
   * code after it has recorded its pid; `pid` is the stub's pid file.
   */
  async function hangRefused(opts: {
    readonly secs: string;
    readonly withTimeout: boolean;
    readonly claude: (pidFile: string) => string;
  }) {
    const env = ownMachine(PKG_VERSION, smallBinary(PKG_VERSION));
    const scratch = lastingTempDir("devd-install-scratch-", () => {});
    const pidFile = join(scratch, "claude.pid");
    const sleep = Bun.which("sleep", { PATH: SYSTEM_PATH });
    if (sleep === null) throw new Error("this machine has no sleep to link");
    linkInto(env.bin, "sleep", sleep);
    const clock = shellClock(scratch, { timeout: opts.withTimeout });
    // The pid file appears whole: the stub writes it aside and moves it into place.
    claudeStub(
      env,
      `echo $$ > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"; ${opts.claude(pidFile)}`,
    );
    const pending = installSplit(env, {
      DEVD_CLAUDE_CHECK_TIMEOUT: opts.secs,
      BASH_ENV: clock.bashEnv,
    });
    let pid = 0;
    let ended = false;
    void pending.finally(() => {
      ended = true;
    });
    try {
      await waitForFile(pidFile, ANSWER_MS);
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(1);
      // The stub runs, and no time has passed: install.sh is still waiting for it.
      expect(() => process.kill(pid, 0)).not.toThrow();
      clock.advance();
      const res = await withDeadline("install.sh", pending, ANSWER_MS);
      expect(res.code).not.toBe(0);
      expect(res.stderr).toBe(`${NO_CLI_MESSAGE}\n`);
      // install.sh returned after it reaped the stub, so the stub is gone.
      expect(() => process.kill(pid, 0)).toThrow();
      const installed = join(env.home, ".devd", "bin", PKG_VERSION, "devd");
      expect(existsSync(installed)).toBe(true);
      expect(realpathSync(join(env.home, ".local", "bin", "devd"))).toBe(realpathSync(installed));
      return clock.calls();
    } finally {
      // A stub that outlived a failed run must not outlive the test. An ended run is
      // reaped, so its pid may be reused: signal only a live one.
      if (pid > 1 && !ended) killQuietly(pid);
      await pending.catch(() => undefined);
    }
  }

  for (const { label, withTimeout, ignoreTerm } of [
    { label: "without timeout on PATH", withTimeout: false, ignoreTerm: false },
    { label: "with timeout on PATH", withTimeout: true, ignoreTerm: false },
    { label: "without timeout on PATH, ignoring TERM", withTimeout: false, ignoreTerm: true },
    { label: "with timeout on PATH, ignoring TERM", withTimeout: true, ignoreTerm: true },
  ]) {
    // These cases wait for no real deadline, but each holds a stub process and a fifo; they
    // run at once, each with its own machine, and none starts a build or a lint.
    // hygiene-allow heavy-concurrent: these cases only wait on install.sh's deadline.
    test.concurrent(
      `a claude that hangs on --version is stopped and install.sh refuses, ${label}`,
      async () => {
        const scratch = lastingTempDir("devd-install-fifo-", () => {});
        const fifo = join(scratch, "block");
        expect(
          (await exec({ cmd: "mkfifo", args: [fifo], purpose: "test: fifo", timeoutMs: SH_MS }))
            .exitCode,
        ).toBe(0);
        const calls = await hangRefused({
          secs: "1",
          withTimeout,
          // The shell builtin read on a fifo with no writer blocks until it is killed.
          claude: () => `${ignoreTerm ? "trap '' TERM; " : ""}read line < "${fifo}"`,
        });
        // With a timeout on PATH, install.sh hands it the deadline and a kill grace.
        expect(calls).toEqual(withTimeout ? ["-k 2 1 claude --version"] : []);
      },
      FIFO_BUDGET,
    );
  }

  // hygiene-allow heavy-concurrent: this case only waits on install.sh's deadline.
  test.concurrent(
    "without timeout on PATH a claude that sleeps past the deadline is stopped at the deadline",
    async () => {
      // The stub outlasts the deadline, so an install that ignored it would wait for the
      // stub. exec makes the recorded pid the sleep itself.
      const calls = await hangRefused({
        secs: "2",
        withTimeout: false,
        // hygiene-allow real-deadline: the stub hangs until install.sh stops it.
        claude: () => "exec sleep 600",
      });
      expect(calls).toEqual([]);
    },
    SMALL_BUDGET,
  );

  // A deadline of 0 would end the probe at once; the default of 10 s lets it finish.
  for (const value of ["0", "", "abc", "-1", "1.5"]) {
    test(
      `DEVD_CLAUDE_CHECK_TIMEOUT=${JSON.stringify(value)} falls back to the default deadline`,
      async () => {
        const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
        claudeStub(env, "echo 2.1.0");
        const res = await installSplit(env, { DEVD_CLAUDE_CHECK_TIMEOUT: value });
        expect(res.stderr).toBe("");
        expect(res.code).toBe(0);
      },
      SMALL_BUDGET,
    );
  }

  test(
    "the old plugin id is uninstalled first; its failure does not stop the install",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      claudeStub(env, "echo 2.1.0", ["plugin uninstall"]);
      const { code, output } = await install(env, PKG_VERSION);
      expect(output).not.toContain("install.sh:");
      expect(code).toBe(0);
      const calls = claudeCalls(env);
      expect(calls.indexOf("plugin uninstall devd@devd-next")).toBeGreaterThanOrEqual(0);
      expect(calls.indexOf("plugin uninstall devd@devd-next")).toBeLessThan(
        calls.indexOf("plugin install devd-next@devd-next"),
      );
      expect(calls).toContain("plugin install devd-next@devd-next");
      expect(calls.filter((c) => c.includes("devd@devd-marketplace"))).toEqual([]);
    },
    SMALL_BUDGET,
  );

  test(
    "a failed install is followed by an update of devd-next@devd-next",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      claudeStub(env, "echo 2.1.0", ["plugin install"]);
      const { code, output } = await install(env, PKG_VERSION);
      expect(output).not.toContain("install.sh:");
      expect(code).toBe(0);
      const calls = claudeCalls(env);
      expect(calls.slice(-5)).toEqual([
        `plugin marketplace add example-handle2/devd-next#v${PKG_VERSION}`,
        "plugin list",
        "plugin install devd-next@devd-next",
        "plugin update devd-next@devd-next",
        "plugin list",
      ]);
      expect(calls.filter((c) => c.includes("devd@devd-marketplace"))).toEqual([]);
    },
    SMALL_BUDGET,
  );

  for (const scenario of ["upgrade", "matching", "failed update", "mismatch", "failed list"]) {
    test(
      `plugin ${scenario} checks the installed version`,
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Each scenario checks a distinct installer outcome.
      async () => {
        const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
        writeFileSync(
          join(env.root, "plugin-version"),
          scenario === "matching" ? PKG_VERSION : "0.0.1",
        );
        if (scenario === "failed update") claudeStub(env, "echo 2.1.0", ["plugin update"]);
        if (scenario === "failed list") claudeStub(env, "echo 2.1.0", ["plugin list"]);
        if (scenario === "mismatch") {
          claudeStub(env, "echo 2.1.0");
          const path = join(env.bin, "claude");
          writeFileSync(
            path,
            readFileSync(path, "utf8").replace(`echo "${PKG_VERSION}" >`, 'echo "0.0.2" >'),
          );
        }
        const { code, output } = await install(env, PKG_VERSION);
        const calls = claudeCalls(env);
        expect(calls).not.toContain("plugin install devd-next@devd-next");
        expect(code === 0).toBe(scenario === "matching" || scenario === "upgrade");
        if (scenario === "matching") {
          expect(output).toContain("already installed");
          expect(calls).not.toContain("plugin update devd-next@devd-next");
        }
        if (scenario === "upgrade") {
          expect(calls.filter((c) => c === "plugin list")).toHaveLength(3);
          expect(calls).toContain("plugin update devd-next@devd-next");
        }
        if (code !== 0) expect(output).not.toContain("installed the devd-next plugin");
        if (scenario === "mismatch") {
          expect(output).toContain(PKG_VERSION);
          expect(output).toContain("0.0.2");
        }
      },
      SMALL_BUDGET,
    );
  }

  const malformedListings: [string, string][] = [
    [
      "duplicate entries",
      "  ❯ devd-next@devd-next\n    Version: 1\n  ❯ devd-next@devd-next\n    Version: 1\n",
    ],
    ["malformed entry", "  devd-next@devd-next\n    Version: 1\n"],
    ["missing version", "  ❯ devd-next@devd-next\n    Scope: user\n"],
    ["empty version", "  ❯ devd-next@devd-next\n    Version:   \n"],
    ["malformed version", "  ❯ devd-next@devd-next\n    Version 1\n"],
    ["ambiguous version", "  ❯ devd-next@devd-next\n    Version: 1\n    Version: 2\n"],
  ];
  for (const [scenario, listing] of malformedListings) {
    test(
      `plugin ${scenario} is rejected`,
      async () => {
        const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
        writeFileSync(join(env.root, "plugin-text"), listing);
        const { code, output } = await install(env, PKG_VERSION);
        expect(code).not.toBe(0);
        expect(output).toContain("inspect claude plugin list");
        expect(claudeCalls(env)).not.toContain("plugin install devd-next@devd-next");
        expect(claudeCalls(env)).not.toContain("plugin update devd-next@devd-next");
      },
      SMALL_BUDGET,
    );
  }

  test(
    "recognizes the target in real Claude CLI list output",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      const listing = readFileSync(join(REPO_ROOT, "test/fixtures/claude/plugin-list.txt"), "utf8");
      writeFileSync(
        join(env.root, "plugin-text"),
        listing.replace("Version: 1.2.3", `Version: ${PKG_VERSION}`),
      );
      const { code, output } = await install(env, PKG_VERSION);
      expect(code).toBe(0);
      expect(output).toContain("already installed");
      expect(claudeCalls(env)).not.toContain("plugin update devd-next@devd-next");
    },
    SMALL_BUDGET,
  );

  test(
    "a non-semver installed version is unreadable and stops the install",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      writeFileSync(join(env.root, "plugin-version"), "release_candidate");
      const { code, output } = await install(env, PKG_VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain("inspect claude plugin list");
      expect(claudeCalls(env)).not.toContain("plugin update devd-next@devd-next");
    },
    SMALL_BUDGET,
  );

  test(
    "unrelated plugin entries do not match the target",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      writeFileSync(
        join(env.root, "plugin-text"),
        `Installed plugins:\n\n  ❯ devd-next@other\n    Version: ${PKG_VERSION}\n  ❯ other@devd-next\n    Version: ${PKG_VERSION}\n`,
      );
      const { code, output } = await install(env, PKG_VERSION);
      expect(code).not.toBe(0); // The fixed listing does not change after install.
      expect(output).toContain("version mismatch");
      expect(claudeCalls(env)).toContain("plugin install devd-next@devd-next");
    },
    SMALL_BUDGET,
  );

  test(
    "DEVD_SKIP_PLUGIN=1 skips the Claude CLI check",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      claudeStub(env, "exit 1");
      const { code, output } = await install(env, PKG_VERSION, { DEVD_SKIP_PLUGIN: "1" });
      expect(code).toBe(0);
      expect(output).not.toContain("install.sh:");
    },
    SMALL_BUDGET,
  );

  test(
    "a tampered binary fails the sha256 check and nothing is installed",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION), true);
      const { code, output } = await install(env, PKG_VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain(`sha256 mismatch for ${asset()}`);
      expect(output).toContain("nothing installed");
      expect(existsSync(join(env.home, ".devd"))).toBe(false);
      expect(existsSync(join(env.home, ".local"))).toBe(false);
      expect(existsSync(env.claudeLog)).toBe(false);
    },
    SMALL_BUDGET,
  );

  test(
    "installs shellcheck and gitleaks into ~/.local/bin when they are missing",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION), false, false);
      for (const tool of ["shellcheck", "gitleaks"])
        expect(Bun.which(tool, { PATH: env.bin })).toBeNull();
      const { env: toolsEnv } = await toolsRelease(env.root);
      const { code, output } = await install(env, PKG_VERSION, toolsEnv);
      expect(output).not.toContain("install.sh:");
      expect(code).toBe(0);
      for (const tool of ["shellcheck", "gitleaks"]) {
        const path = join(env.home, ".local", "bin", tool);
        expect(existsSync(path)).toBe(true);
        expect((await sh(env, tool)).stdout).toBe(`stub ${tool}\n`);
      }
      expect(output).toContain("installed shellcheck");
      expect(output).toContain("installed gitleaks");
    },
    TOOLS_BUDGET,
  );

  test(
    "a wrong tool checksum stops the install with nothing installed",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION), false, false);
      // The stub archives do not match the sha256 pinned in install.sh.
      const { env: toolsEnv } = await toolsRelease(env.root);
      const { code, output } = await install(env, PKG_VERSION, {
        DEVD_TOOLS_BASE_URL: toolsEnv.DEVD_TOOLS_BASE_URL ?? "",
      });
      expect(code).not.toBe(0);
      expect(output).toContain("sha256 mismatch for");
      expect(output).toContain("nothing installed");
      expect(existsSync(join(env.home, ".local"))).toBe(false);
      expect(existsSync(join(env.home, ".devd"))).toBe(false);
      expect(existsSync(env.claudeLog)).toBe(false);
    },
    TOOLS_BUDGET,
  );

  test(
    "tools already on PATH are not downloaded",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      const { code, output } = await install(env, PKG_VERSION, {
        DEVD_TOOLS_BASE_URL: "file:///nonexistent",
      });
      expect(code).toBe(0);
      expect(output).not.toContain("installed shellcheck");
    },
    SMALL_BUDGET,
  );

  test(
    "a release whose binary reports another version is refused",
    async () => {
      const env = machine("9.9.9", smallBinary(PKG_VERSION));
      const { code, output } = await install(env, "9.9.9");
      expect(code).not.toBe(0);
      expect(output).toContain(`reports version ${PKG_VERSION}, expected 9.9.9`);
      expect(existsSync(join(env.home, ".devd"))).toBe(false);
    },
    SMALL_BUDGET,
  );

  test(
    "a missing release is refused and nothing is installed",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      const { code, output } = await install(env, "7.7.7");
      expect(code).not.toBe(0);
      expect(output).toContain("could not download");
      expect(existsSync(join(env.home, ".devd"))).toBe(false);
    },
    SMALL_BUDGET,
  );

  test(
    "no version and no latest file stops and names the source",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
      const { code, output } = await install(env, "");
      expect(code).toBe(1);
      expect(output).toContain(`could not read the latest version from ${env.baseUrl}/latest`);
    },
    SMALL_BUDGET,
  );
});

describe("install.sh and the system link", () => {
  const V = "1.2.3";
  // A directory left at mode 555 cannot be removed with the temp dirs.
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) chmodSync(d, 0o755);
  });

  /** A machine with a system link directory of `mode`, holding `content` (a symlink to the old release unless given). */
  function withLink(mode: number, content?: { file: string } | { target: string }) {
    const env = machine(V, smallBinary(V));
    const dir = join(env.root, "sys");
    const link = join(dir, "devd");
    const old = join(env.home, ".devd", "bin", "0.0.1", "devd");
    mkdirSync(dir);
    if (content !== undefined && "file" in content) writeFileSync(link, content.file);
    else symlinkSync(content?.target ?? old, link);
    chmodSync(dir, mode);
    dirs.push(dir);
    const sudoLog = join(env.root, "sudo.log");
    writeFileSync(sudoLog, "");
    const extra = { DEVD_SKIP_PLUGIN: "1", DEVD_SYSTEM_LINK: link, DEVD_SKIP_SYSTEM_LINK: "0" };
    return {
      env,
      dir,
      link,
      old,
      sudoLog,
      extra,
      target: join(env.home, ".devd", "bin", V, "devd"),
    };
  }

  /** A `sudo` that logs its argv, opens the directory, runs the rest after -n (when `act`), and closes it again. */
  function sudoStub(env: Machine, dir: string, log: string, exitCode: number | null): void {
    const run =
      exitCode === null
        ? 'chmod u+w "$D"; "$@"; rc=$?; chmod 555 "$D"; exit $rc'
        : `exit ${exitCode}`;
    writeFileSync(
      join(env.bin, "sudo"),
      `#!/bin/sh\nD="${dir}"\necho "$*" >> "${log}"\n[ "$1" = -n ] && shift\n${run}\n`,
      { mode: 0o755 },
    );
  }

  const calls = (log: string) => readFileSync(log, "utf8").split("\n").filter(Boolean);
  const SUDO = { DEVD_SYSTEM_LINK_SUDO: "1" };

  test(
    "a stale link is repointed with one sudo -n ln -sfn, and a second run does nothing",
    async () => {
      const c = withLink(0o555);
      sudoStub(c.env, c.dir, c.sudoLog, null);
      const first = await install(c.env, V, { ...c.extra, ...SUDO });
      expect(first.code).toBe(0);
      expect(readlinkSync(c.link)).toBe(c.target);
      expect(calls(c.sudoLog)).toHaveLength(1);
      expect(calls(c.sudoLog)[0]).toStartWith("-n ln -sfn");
      const second = await install(c.env, V, { ...c.extra, ...SUDO });
      expect(second.code).toBe(0);
      expect(second.output).toContain("already points at");
      expect(calls(c.sudoLog)).toHaveLength(1);
    },
    2 * SMALL_BUDGET,
  );

  test(
    "a writable link directory takes plain ln and no sudo",
    async () => {
      const c = withLink(0o755);
      sudoStub(c.env, c.dir, c.sudoLog, 1);
      const res = await install(c.env, V, c.extra);
      expect(res.code).toBe(0);
      expect(readlinkSync(c.link)).toBe(c.target);
      expect(calls(c.sudoLog)).toEqual([]);
    },
    SMALL_BUDGET,
  );

  const sudoCases: [string, number][] = [
    ["a sudo that refuses", 1],
    ["a sudo that does nothing and exits 0", 0],
  ];
  for (const [label, exitCode] of sudoCases) {
    test(
      `${label} leaves the link, succeeds and prints the repoint command`,
      async () => {
        const c = withLink(0o555);
        sudoStub(c.env, c.dir, c.sudoLog, exitCode);
        const res = await install(c.env, V, { ...c.extra, ...SUDO });
        expect(res.code).toBe(0);
        expect(res.output).toContain(`To add it, run: sudo ln -sfn ${c.target} ${c.link}`);
        expect(res.output).toContain(`devd ${V} is installed`);
        expect(readlinkSync(c.link)).toBe(c.old);
        expect(existsSync(c.target)).toBe(true);
        expect(realpathSync(join(c.env.home, ".local", "bin", "devd"))).toBe(
          realpathSync(c.target),
        );
      },
      SMALL_BUDGET + SH_MS,
    );
  }

  test(
    "DEVD_SKIP_SYSTEM_LINK leaves even a regular file alone",
    async () => {
      const c = withLink(0o755, { file: "keep" });
      sudoStub(c.env, c.dir, c.sudoLog, null);
      const res = await install(c.env, V, { ...c.extra, DEVD_SKIP_SYSTEM_LINK: "1" });
      expect(res.code).toBe(0);
      expect(readFileSync(c.link, "utf8")).toBe("keep");
      expect(calls(c.sudoLog)).toEqual([]);
      expect(existsSync(c.target)).toBe(true);
    },
    SMALL_BUDGET,
  );

  const refused: [string, { file: string } | { target: string }, string][] = [
    ["a regular file", { file: "precious" }, "a regular file"],
    ["a symlink to another program", { target: "/etc/hosts" }, "a symlink to /etc/hosts"],
  ];
  for (const [label, content, what] of refused) {
    test(
      `${label} at the link path is refused before anything is installed`,
      async () => {
        const c = withLink(0o755, content);
        const before = lstatSync(c.link).mtimeMs;
        const res = await install(c.env, V, c.extra);
        expect(res.code).not.toBe(0);
        expect(res.output).toContain(
          `install.sh: ${c.link} is ${what}; not touching it. Remove it by hand, then run scripts/install.sh ${V} again.`,
        );
        expect(lstatSync(c.link).mtimeMs).toBe(before);
        if ("file" in content) expect(readFileSync(c.link, "utf8")).toBe("precious");
        else expect(readlinkSync(c.link)).toBe("/etc/hosts");
        expect(existsSync(join(c.env.home, ".devd", "bin", V))).toBe(false);
      },
      SMALL_BUDGET,
    );
  }

  test(
    "a directory at the link path is refused and left alone",
    async () => {
      const c = withLink(0o755);
      const { rmSync } = await import("node:fs");
      rmSync(c.link);
      mkdirSync(c.link);
      const res = await install(c.env, V, c.extra);
      expect(res.code).not.toBe(0);
      expect(res.output).toContain(`install.sh: ${c.link} is a directory; not touching it.`);
      expect(lstatSync(c.link).isDirectory()).toBe(true);
      expect(existsSync(join(c.env.home, ".devd", "bin", V))).toBe(false);
    },
    SMALL_BUDGET,
  );

  test(
    "a link to ~/.local/bin/devd is accepted and left as it is",
    async () => {
      const c = withLink(0o755);
      const { rmSync } = await import("node:fs");
      rmSync(c.link);
      const want = join(c.env.home, ".local", "bin", "devd");
      symlinkSync(want, c.link);
      sudoStub(c.env, c.dir, c.sudoLog, 1);
      const before = lstatSync(c.link);
      const res = await install(c.env, V, c.extra);
      expect(res.code).toBe(0);
      expect(lstatSync(c.link).ino).toBe(before.ino);
      expect(lstatSync(c.link).mtimeMs).toBe(before.mtimeMs);
      expect(readlinkSync(c.link)).toBe(want);
      expect(calls(c.sudoLog)).toEqual([]);
    },
    SMALL_BUDGET,
  );

  test(
    "no link at the path: it is created as a link to ~/.local/bin/devd",
    async () => {
      const c = withLink(0o755);
      const { rmSync } = await import("node:fs");
      rmSync(c.link);
      const res = await install(c.env, V, c.extra);
      expect(res.code).toBe(0);
      expect(lstatSync(c.link, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
      expect(readlinkSync(c.link)).toBe(join(c.env.home, ".local", "bin", "devd"));
    },
    SMALL_BUDGET,
  );

  test(
    "no link at the path and a sudo that refuses: succeeds and prints the ln command",
    async () => {
      const c = withLink(0o555);
      const { rmSync } = await import("node:fs");
      chmodSync(c.dir, 0o755);
      rmSync(c.link);
      chmodSync(c.dir, 0o555);
      sudoStub(c.env, c.dir, c.sudoLog, 1);
      const res = await install(c.env, V, { ...c.extra, ...SUDO });
      expect(res.code).toBe(0);
      const want = join(c.env.home, ".local", "bin", "devd");
      expect(res.output).toContain(`To add it, run: sudo ln -s ${want} ${c.link}`);
      expect(() => lstatSync(c.link)).toThrow(/ENOENT/);
    },
    SMALL_BUDGET + SH_MS,
  );
});

/** The index the act lookup migration adds. */
const INDEX = "events_tick_act_key";
/** The version before the migration that adds the act index. */
const OLD_VERSION = 67;

function indexNames(path: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => r.name);
  } finally {
    db.close();
  }
}

describe("install.sh opens the store", () => {
  test(
    "a store at the old schema has the act index after the install, before any poll",
    async () => {
      const env = machine(PKG_VERSION, await buildHostBinary(), false, true, tempDir());
      const dir = join(env.home, ".devd");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ projects: {}, connections: {} }));
      const dbPath = join(dir, "devd.db");
      const old = new Database(dbPath, { create: true });
      for (const m of MIGRATIONS.filter((x) => x.version <= OLD_VERSION)) {
        old.run(m.sql);
        old.run(`PRAGMA user_version = ${m.version}`);
      }
      old.close();
      expect(indexNames(dbPath)).not.toContain(INDEX);

      const { code } = await install(env, PKG_VERSION);
      expect(code).toBe(0);
      expect(indexNames(dbPath)).toContain(INDEX);
    },
    INSTALL_MS + CLEANUP_MS,
  );

  test(
    "a configured store that cannot be opened fails the install and leaves nothing linked",
    async () => {
      const env = machine(PKG_VERSION, await buildHostBinary(), false, true, tempDir());
      const dir = join(env.home, ".devd");
      mkdirSync(join(dir, "devd.db"), { recursive: true });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ projects: {}, connections: {} }));
      const { code, output } = await install(env, PKG_VERSION);
      expect(output).toContain("could not open the devd store");
      expect(code).not.toBe(0);
      expect(existsSync(join(env.home, ".local", "bin", "devd"))).toBe(false);
      expect(existsSync(join(dir, "bin", PKG_VERSION, "devd"))).toBe(false);
    },
    INSTALL_MS + CLEANUP_MS,
  );
});

/** The kinds of claude call the scripted fake answers, keyed by the call's arguments. */
type CallKind = "probe" | "list" | "install" | "update";
/** One scripted answer: what the call prints and its exit code (0 when left out). */
type Answer = { out?: string; code?: number };

/**
 * A claude that logs every call with its arguments, the version probe too, and answers
 * the n-th call of each kind with the n-th scripted answer (default: exit 0, no output).
 * `plugin marketplace list` names devd-next, so install.sh removes it first.
 */
function scriptedClaude(env: Machine, script: Partial<Record<CallKind, Answer[]>>): void {
  const dir = join(env.root, "answers");
  mkdirSync(dir);
  const all: Partial<Record<CallKind, Answer[]>> = {
    probe: [{ out: "2.1.0 (Claude Code)\n" }],
    ...script,
  };
  for (const [kind, answers] of Object.entries(all)) {
    for (const [i, a] of (answers ?? []).entries()) {
      writeFileSync(join(dir, `${kind}.${i + 1}.out`), a.out ?? "");
      writeFileSync(join(dir, `${kind}.${i + 1}.code`), String(a.code ?? 0));
    }
  }
  writeFileSync(
    join(env.bin, "claude"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${env.claudeLog}"
case "$*" in
  --version) kind=probe ;;
  "plugin list") kind=list ;;
  "plugin install devd-next@devd-next") kind=install ;;
  "plugin update devd-next@devd-next") kind=update ;;
  "plugin marketplace list") echo '  ❯ devd-next'; exit 0 ;;
  *) exit 0 ;;
esac
n=$(cat "${dir}/$kind.count" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "${dir}/$kind.count"
[ -f "${dir}/$kind.$n.out" ] && cat "${dir}/$kind.$n.out"
[ -f "${dir}/$kind.$n.code" ] && exit "$(cat "${dir}/$kind.$n.code")"
exit 0
`,
    { mode: 0o755 },
  );
}

/** `claude plugin list` output with one devd-next@devd-next entry at `version`. */
const listed = (version: string): Answer => ({
  out: `Installed plugins:\n\n  ❯ devd-next@devd-next\n    Version: ${version}\n    Scope: user\n    Status: ✔ enabled\n`,
});
const NONE: Answer = { out: "No plugins installed.\n" };
const OLD = "0.0.1";
const NEWER = "999.0.0";
const FAIL: Answer = { code: 1 };

const INSTALL_CALL = "plugin install devd-next@devd-next";
const UPDATE_CALL = "plugin update devd-next@devd-next";
/** The calls before install.sh installs or updates the plugin, when the first list has no `<v>`. */
const BEFORE = [
  "--version",
  "plugin uninstall devd@devd-next",
  "plugin list",
  "plugin marketplace list",
  "plugin marketplace remove devd-next",
  `plugin marketplace add example-handle2/devd-next#v${PKG_VERSION}`,
  "plugin list",
];

const MISMATCH_NONE = `devd-next plugin version mismatch: requested ${PKG_VERSION}, installed none`;
const mismatch = (v: string) =>
  `devd-next plugin version mismatch: requested ${PKG_VERSION}, installed ${v}`;
const UNREADABLE = "could not determine the installed devd-next plugin version";

/** [what the final list shows, its answer, the expected die message or null]. */
const finals = (rows: [string, Answer, string | null][]) => rows;

type PluginCase = {
  name: string;
  script: Partial<Record<CallKind, Answer[]>>;
  calls: string[];
  /** The die message, or null for exit 0. */
  error: string | null;
};

const pluginCases: PluginCase[] = [
  // The second list has no entry: install, then update when install fails.
  {
    name: "no entry: install succeeds",
    script: { list: [listed(OLD), NONE, listed(PKG_VERSION)] },
    calls: [...BEFORE, INSTALL_CALL, "plugin list"],
    error: null,
  },
  {
    name: "no entry: install fails, update succeeds",
    script: { list: [listed(OLD), NONE, listed(PKG_VERSION)], install: [FAIL] },
    calls: [...BEFORE, INSTALL_CALL, UPDATE_CALL, "plugin list"],
    error: null,
  },
  {
    name: "no entry: install and update fail",
    script: { list: [listed(OLD), NONE], install: [FAIL], update: [FAIL] },
    calls: [...BEFORE, INSTALL_CALL, UPDATE_CALL],
    error: "could not install the devd-next plugin",
  },
  {
    name: "no entry: install succeeds, final list has no entry",
    script: { list: [listed(OLD), NONE, NONE] },
    calls: [...BEFORE, INSTALL_CALL, "plugin list"],
    error: MISMATCH_NONE,
  },
  {
    name: "no entry: install succeeds, final list has another version",
    script: { list: [listed(OLD), NONE, listed(OLD)] },
    calls: [...BEFORE, INSTALL_CALL, "plugin list"],
    error: mismatch(OLD),
  },
  {
    name: "the first list already has <v>",
    script: { list: [listed(PKG_VERSION)] },
    calls: ["--version", "plugin uninstall devd@devd-next", "plugin list"],
    error: null,
  },
  // An entry at the second list: update.
  ...finals([
    ["shows <v>", listed(PKG_VERSION), null],
    ["shows no entry", NONE, MISMATCH_NONE],
    ["shows an older version", listed(OLD), mismatch(OLD)],
    ["shows a newer version", listed(NEWER), mismatch(NEWER)],
    ["is unreadable", listed("banana"), UNREADABLE],
  ]).map(
    ([final, answer, error]): PluginCase => ({
      name: `update succeeds, final list ${final}`,
      script: { list: [listed(OLD), listed(OLD), answer] },
      calls: [...BEFORE, UPDATE_CALL, "plugin list"],
      error,
    }),
  ),
  // A failed update after an entry was listed.
  {
    name: "(a) update fails, no entry, install succeeds",
    script: { list: [listed(OLD), listed(OLD), NONE, listed(PKG_VERSION)], update: [FAIL] },
    calls: [...BEFORE, UPDATE_CALL, "plugin list", INSTALL_CALL, "plugin list"],
    error: null,
  },
  {
    name: "(b) update fails, no entry, install fails, no entry",
    script: { list: [listed(OLD), listed(OLD), NONE, NONE], update: [FAIL], install: [FAIL] },
    calls: [...BEFORE, UPDATE_CALL, "plugin list", INSTALL_CALL, "plugin list"],
    error: MISMATCH_NONE,
  },
  {
    name: "(c) update fails, no entry, install exits 1 but <v> is listed",
    script: {
      list: [listed(OLD), listed(OLD), NONE, listed(PKG_VERSION)],
      update: [FAIL],
      install: [FAIL],
    },
    calls: [...BEFORE, UPDATE_CALL, "plugin list", INSTALL_CALL, "plugin list"],
    error: null,
  },
  {
    name: "(d) update fails, the old entry is still listed",
    script: { list: [listed(OLD), listed(OLD), listed(OLD)], update: [FAIL] },
    calls: [...BEFORE, UPDATE_CALL, "plugin list"],
    error: "could not update the devd-next plugin",
  },
  ...finals([
    ["no entry", NONE, MISMATCH_NONE],
    ["the old version", listed(OLD), mismatch(OLD)],
    ["an unreadable entry", listed("1.2"), UNREADABLE],
  ]).map(
    ([final, answer, error]): PluginCase => ({
      name: `(e) update fails, no entry, install succeeds, final list shows ${final}`,
      script: { list: [listed(OLD), listed(OLD), NONE, answer], update: [FAIL] },
      calls: [...BEFORE, UPDATE_CALL, "plugin list", INSTALL_CALL, "plugin list"],
      error,
    }),
  ),
  {
    name: "(f) update fails, then the list exits 1",
    script: { list: [listed(OLD), listed(OLD), FAIL], update: [FAIL] },
    calls: [...BEFORE, UPDATE_CALL, "plugin list"],
    error: "could not list installed plugins",
  },
  {
    name: "(f) update fails, then the list shows a malformed target",
    script: { list: [listed(OLD), listed(OLD), listed("banana")], update: [FAIL] },
    calls: [...BEFORE, UPDATE_CALL, "plugin list"],
    error: UNREADABLE,
  },
];

describe("install.sh plugin install and update, call by call", () => {
  for (const c of pluginCases) {
    test(
      c.name,
      async () => {
        const env = machine(PKG_VERSION, smallBinary(PKG_VERSION));
        scriptedClaude(env, c.script);
        const { code, stderr } = await installSplit(env);
        expect(claudeCalls(env)).toEqual(c.calls);
        if (c.error === null) {
          expect(stderr).not.toContain("install.sh:");
          expect(code).toBe(0);
        } else {
          expect(stderr).toContain(`install.sh: ${c.error}`);
          expect(code).not.toBe(0);
        }
      },
      SMALL_BUDGET,
    );
  }
});

/** install.sh's die and read_plugin_version, cut out to run alone. */
function readPluginVersionScript(): string {
  const text = readFileSync(join(REPO_ROOT, "scripts/install.sh"), "utf8");
  const fn = (name: string) => {
    const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, "m").exec(text)?.[0];
    if (found === undefined) throw new Error(`install.sh has no ${name}`);
    return found;
  };
  return `${fn("die")}${fn("read_plugin_version")}read_plugin_version\n`;
}

const HEADER = "Installed plugins:\n\n";
const target = (fields: string) => `  ❯ devd-next@devd-next\n${fields}    Scope: user\n`;
const at = (v: string) => target(`    Version: ${v}\n`);
const DIGITS_16 = "1000000000000000";
const DIGITS_15 = "999999999999999";

/** [name, list output, list exit code, the expected result: a version, "none" or "unreadable"]. */
const versionFixtures: [string, string, number, string][] = [
  ["target entry", HEADER + at("0.9.42"), 0, "0.9.42"],
  ["no entries", "No plugins installed.\n", 0, "none"],
  [
    "target between other plugins",
    `${HEADER}  ❯ other@example\n    Version: 1.0.0\n${at("0.9.42")}  ❯ more@example\n    Version: 2.0.0\n`,
    0,
    "0.9.42",
  ],
  ["two target entries", HEADER + at("0.9.42") + at("0.9.42"), 0, "unreadable"],
  [
    "two Version lines",
    HEADER + target("    Version: 0.9.42\n    Version: 0.9.42\n"),
    0,
    "unreadable",
  ],
  ["no Version line", HEADER + target(""), 0, "unreadable"],
  ["unindented Version line", HEADER + target("Version: 0.9.42\n"), 0, "unreadable"],
  ["Version with no colon", HEADER + target("    Version 0.9.42\n"), 0, "unreadable"],
  ["Version: banana", HEADER + at("banana"), 0, "unreadable"],
  ["Version: 1.2", HEADER + at("1.2"), 0, "unreadable"],
  ["Version: 1.2.3 extra", HEADER + at("1.2.3 extra"), 0, "unreadable"],
  ["a bare id line outside a header", `${HEADER}devd-next@devd-next\n`, 0, "unreadable"],
  ["16-digit major", HEADER + at(`${DIGITS_16}.0.0`), 0, "unreadable"],
  ["16-digit minor", HEADER + at(`0.${DIGITS_16}.0`), 0, "unreadable"],
  ["16-digit patch", HEADER + at(`0.0.${DIGITS_16}`), 0, "unreadable"],
  ["leading zero in major", HEADER + at("00.9.42"), 0, "unreadable"],
  ["leading zero in minor", HEADER + at("0.09.42"), 0, "unreadable"],
  ["list exits 1", HEADER + at("0.9.42"), 1, "unreadable"],
  ["15-digit major", HEADER + at(`${DIGITS_15}.0.0`), 0, `${DIGITS_15}.0.0`],
  ["15-digit minor", HEADER + at(`0.${DIGITS_15}.0`), 0, `0.${DIGITS_15}.0`],
  ["15-digit patch", HEADER + at(`0.0.${DIGITS_15}`), 0, `0.0.${DIGITS_15}`],
  [
    "a prose line naming the id, no entries",
    "No plugins installed. Run claude plugin install devd-next@devd-next to add it.\n",
    0,
    "none",
  ],
];

describe("read_plugin_version", () => {
  for (const [name, out, listCode, expected] of versionFixtures) {
    test(
      `${name} gives ${expected}`,
      async () => {
        const dir = tempDir();
        writeFileSync(join(dir, "list.txt"), out);
        writeFileSync(
          join(dir, "claude"),
          `#!/bin/sh\ncat "${join(dir, "list.txt")}"\nexit ${listCode}\n`,
          { mode: 0o755 },
        );
        const res = await exec({
          cmd: Bun.which("bash", { PATH: SYSTEM_PATH }) ?? "bash",
          args: ["-c", readPluginVersionScript()],
          purpose: "test: read_plugin_version",
          timeoutMs: SH_MS,
          env: childEnv(dir, { PATH: `${dir}:${SYSTEM_PATH}` }),
        });
        if (expected === "unreadable") {
          expect(res.exitCode).toBe(1);
          expect(res.stdout).toBe("");
        } else {
          expect(res.exitCode).toBe(0);
          expect(res.stdout).toBe(expected === "none" ? "" : `${expected}\n`);
        }
      },
      SH_MS + CLEANUP_MS,
    );
  }
});
