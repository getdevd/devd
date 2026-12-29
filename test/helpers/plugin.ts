import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const HookCommand = z.strictObject({
  type: z.literal("command"),
  command: z.string(),
  timeout: z.number(),
});
const HooksFile = z.strictObject({
  hooks: z.record(
    z.string(),
    z
      .array(z.strictObject({ matcher: z.string().optional(), hooks: z.array(HookCommand).min(1) }))
      .min(1),
  ),
});
const PluginManifest = z.object({ name: z.string(), hooks: z.string() });

/**
 * Every hook command of the plugin rooted at `pluginRoot` (a source tree or an
 * installed copy), with its event and tool matcher. The hooks file is the one
 * plugin.json names.
 */
export function pluginHookCommands(
  pluginRoot: string,
): { event: string; matcher: string | null; command: string }[] {
  const manifest = PluginManifest.parse(
    JSON.parse(readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8")),
  );
  const file = HooksFile.parse(
    JSON.parse(readFileSync(resolve(pluginRoot, manifest.hooks), "utf8")),
  );
  return Object.entries(file.hooks).flatMap(([event, groups]) =>
    groups.flatMap((g) =>
      g.hooks.map((h) => ({ event, matcher: g.matcher ?? null, command: h.command })),
    ),
  );
}

const InstalledPlugins = z.object({
  plugins: z.record(z.string(), z.array(z.object({ installPath: z.string() })).min(1)),
});

/** Where Claude Code installed `plugin` (name@marketplace), from its config dir. */
export function installedPluginPath(claudeConfigDir: string, plugin: string): string | null {
  const file = InstalledPlugins.parse(
    JSON.parse(readFileSync(join(claudeConfigDir, "plugins", "installed_plugins.json"), "utf8")),
  );
  return file.plugins[plugin]?.[0]?.installPath ?? null;
}

/**
 * Writes the Claude Code config that `devd doctor` reads for its hooks-loaded check, into
 * `<home>/.claude`. `installed` and `enabled` default to true; `plugin` is name@marketplace.
 */
export function writeClaudePlugins(
  home: string,
  opts: { installed?: boolean; enabled?: boolean; plugin?: string } = {},
): void {
  const plugin = opts.plugin ?? "devd-next@devd-next";
  const dir = join(home, ".claude");
  mkdirSync(join(dir, "plugins"), { recursive: true });
  const installed = opts.installed ?? true;
  writeFileSync(
    join(dir, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: installed ? { [plugin]: [{ scope: "user", installPath: join(dir, "x") }] } : {},
    }),
  );
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ enabledPlugins: { [plugin]: opts.enabled ?? true } }),
  );
}
