/**
 * The install with the real claude CLI. Not part of `bun test`: it depends on the
 * operator's installed claude, so it runs only on purpose:
 *
 *   bun run test:live:claude
 *
 * Prerequisites, checked first: DEVD_LIVE=1, and `claude` on PATH. The plugin installs
 * from a fixture copy of the marketplace into a throwaway CLAUDE_CONFIG_DIR, and the
 * real ~/.claude files must not change.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildHostBinary, PKG_VERSION, REPO_ROOT } from "../helpers/cli.ts";
import { INSTALL_MS, install, machine, SH_MS, sh, sha256 } from "../helpers/install-machine.ts";
import { installedPluginPath, pluginHookCommands } from "../helpers/plugin.ts";

let realClaude = "";

beforeAll(() => {
  if (process.env.DEVD_LIVE !== "1") throw new Error("a live test: set DEVD_LIVE=1 to run it");
  const found = Bun.which("claude");
  if (found === null) throw new Error("a live test: the real claude CLI is not on PATH");
  realClaude = found;
});

/** Compile, install with the real claude, then `command -v`, each hook, and cleanup. */
const BUDGET = 120_000 + 2 * INSTALL_MS + 12 * SH_MS + 10_000;

describe("install.sh with the real claude", () => {
  test(
    "the plugin installs from the fixture marketplace into a throwaway config dir, and an installed hook runs the fixture binary",
    async () => {
      const binary = await buildHostBinary();
      const env = machine(PKG_VERSION, binary);
      // The real claude replaces the stub. install.sh runs with a fixture HOME and a
      // minimal PATH, but claude gets the real HOME and PATH back: a version-manager
      // shim (mise, asdf) for claude needs its own config under the real HOME, and
      // hangs without it. CLAUDE_CONFIG_DIR alone keeps claude off the real ~/.claude.
      // It is started by the path PATH gives, not its realpath, so a shim keeps its name.
      const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
      // hygiene-allow machine-env: this live test runs the operator's own claude on purpose.
      const machinePath = process.env.PATH ?? "";
      writeFileSync(
        join(env.bin, "claude"),
        `#!/bin/sh\nHOME=${quote(homedir())} PATH=${quote(machinePath)} exec ${quote(realClaude)} "$@"\n`,
        { mode: 0o755 },
      );

      // The marketplace is a fixture copy of the repo's marketplace and plugin.
      const marketplace = join(env.home, "fixture-marketplace");
      cpSync(join(REPO_ROOT, ".claude-plugin"), join(marketplace, ".claude-plugin"), {
        recursive: true,
      });
      cpSync(join(REPO_ROOT, "plugin"), join(marketplace, "plugin"), { recursive: true });

      // A throwaway Claude config dir, so the real ~/.claude is never touched.
      const claudeConfig = join(env.home, "claude-config");
      mkdirSync(claudeConfig);
      const realFiles = [
        join(homedir(), ".claude", "settings.json"),
        join(homedir(), ".claude", "plugins", "installed_plugins.json"),
        join(homedir(), ".claude", "plugins", "known_marketplaces.json"),
      ];
      const mtimes = () =>
        realFiles.map((f) => ({ f, mtime: existsSync(f) ? statSync(f).mtimeMs : null }));
      const realBefore = mtimes();

      const { code, output } = await install(env, PKG_VERSION, {
        CLAUDE_CONFIG_DIR: claudeConfig,
        DEVD_PLUGIN_MARKETPLACE: marketplace,
      });
      expect({ code, output }).toEqual({ code: 0, output: expect.stringContaining("devd") });

      const pluginPath = installedPluginPath(claudeConfig, "devd-next@devd-next");
      expect(pluginPath).not.toBeNull();
      if (pluginPath === null) return;
      // Installed into the throwaway config dir, not read from the source tree.
      expect(realpathSync(pluginPath).startsWith(realpathSync(claudeConfig))).toBe(true);

      const hooks = pluginHookCommands(pluginPath);
      expect(hooks.length).toBeGreaterThan(0);
      const link = join(env.home, ".local", "bin", "devd");
      const installed = join(env.home, ".devd", "bin", PKG_VERSION, "devd");
      expect(sha256(installed)).toBe(sha256(binary));
      expect((await sh(env, "command -v devd")).stdout.trim()).toBe(link);
      expect(realpathSync(link)).toBe(realpathSync(installed));
      for (const { command } of hooks) {
        const res = await sh(env, command);
        expect({ command, code: res.exitCode, stderr: res.stderr }).toEqual({
          command,
          code: 0,
          stderr: "",
        });
      }

      expect(mtimes()).toEqual(realBefore);
    },
    BUDGET,
  );
});
