import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export type HooksCheck = {
  readonly state: "ok" | "fail";
  /** What is wrong, with the fix; empty when the check passes. */
  readonly detail: string;
  /** The configured plugin id; absent when none is set. */
  readonly plugin?: string;
};

const InstalledPlugins = z.looseObject({ plugins: z.record(z.string(), z.unknown()) });
const Settings = z.looseObject({ enabledPlugins: z.record(z.string(), z.unknown()).optional() });

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** The project root Claude reads project settings from: the nearest directory with a .git, else `cwd`. */
function projectRoot(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

/**
 * Whether Claude Code has the devd-next plugin installed and enabled for a session started in
 * `cwd`, read from its config directory and the settings files of its project root. It does not run the
 * Claude CLI. A plugin named devd from the old system does not count: Claude drops the hooks
 * of a second plugin with the same name.
 */
export function hooksLoadedCheck(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  /** `release.plugin_id`; absent: the check is skipped and passes. */
  pluginId: string | undefined,
): HooksCheck {
  if (pluginId === undefined) return { state: "ok", detail: "" };
  const dir =
    env.CLAUDE_CONFIG_DIR === undefined || env.CLAUDE_CONFIG_DIR === ""
      ? join(env.HOME ?? homedir(), ".claude")
      : env.CLAUDE_CONFIG_DIR;
  const installed = InstalledPlugins.safeParse(
    readJson(join(dir, "plugins", "installed_plugins.json")),
  );
  const present = installed.success && Object.hasOwn(installed.data.plugins, pluginId);
  if (!present)
    return {
      state: "fail",
      detail: `the plugin ${pluginId} is not installed, so no devd hook fires (fix: claude plugin install ${pluginId})`,
    };
  // Claude applies the local settings of the project over its shared settings, and both
  // over the user settings. The first scope that sets the plugin decides.
  const root = projectRoot(cwd);
  const scopes = [
    join(root, ".claude", "settings.local.json"),
    join(root, ".claude", "settings.json"),
    join(dir, "settings.json"),
  ];
  let enabled = false;
  for (const file of scopes) {
    const settings = Settings.safeParse(readJson(file));
    const value = settings.success ? settings.data.enabledPlugins?.[pluginId] : undefined;
    if (typeof value === "boolean") {
      enabled = value;
      break;
    }
  }
  if (!enabled)
    return {
      state: "fail",
      detail: `the plugin ${pluginId} is installed but not enabled, so no devd hook fires (fix: claude plugin enable ${pluginId})`,
    };
  return { state: "ok", detail: "", plugin: pluginId };
}
