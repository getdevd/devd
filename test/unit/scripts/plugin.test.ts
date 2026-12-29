import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PKG_VERSION, REPO_ROOT } from "../../helpers/paths.ts";
import { pluginHookCommands } from "../../helpers/plugin.ts";

const read = (path: string): unknown => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));

describe("toolchain pin", () => {
  test("the running Bun is the pinned exact version", () => {
    const pkg = z
      .object({ packageManager: z.string(), engines: z.object({ bun: z.string() }) })
      .parse(read("package.json"));
    const pinned = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8").trim();
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.packageManager).toBe(`bun@${pinned}`);
    expect(pkg.engines.bun).toBe(pinned);
    expect(Bun.version).toBe(pinned);
  });
});

describe("plugin", () => {
  test("every hook calls `devd hook <event>` on PATH for its own event, or a guard for its tools", () => {
    const commands = pluginHookCommands(join(REPO_ROOT, "plugin"));
    const guards = commands.filter((c) => c.matcher !== null);
    expect(commands.length).toBeGreaterThan(guards.length);
    for (const { event, command } of commands.filter((c) => c.matcher === null))
      expect(command).toBe(`devd hook ${event}`);
    expect(guards).toEqual([
      { event: "PreToolUse", matcher: "Bash", command: "devd hook pre-bash" },
      { event: "PreToolUse", matcher: "Edit|Write", command: "devd hook pre-edit" },
      { event: "PostToolUse", matcher: "AskUserQuestion", command: "devd hook PostToolUse" },
    ]);
  });

  test("plugin, marketplace and package versions agree", () => {
    const plugin = z
      .object({ name: z.string(), version: z.string(), hooks: z.literal("./hooks.json") })
      .parse(read("plugin/.claude-plugin/plugin.json"));
    const market = z
      .object({
        name: z.string(),
        plugins: z.array(z.object({ name: z.string(), source: z.string(), version: z.string() })),
      })
      .parse(read(".claude-plugin/marketplace.json"));
    // Two plugins named devd make Claude drop the hooks of one: the name must stay devd-next.
    expect(plugin.name).toBe("devd-next");
    expect(market.name).toBe("devd-next");
    expect(plugin.version).toBe(PKG_VERSION);
    expect(market.plugins).toEqual([
      { name: "devd-next", source: "./plugin", version: PKG_VERSION },
    ]);
  });
});
