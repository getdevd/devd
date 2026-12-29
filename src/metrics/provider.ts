/**
 * The billing provider of a logged turn. A turn row stores no provider: this one fixed rule
 * derives it from the turn's tool and the configured route.
 */
import type { Config } from "../core/config.ts";

/** The provider that bills the tool when `usage.routes` does not name another. */
const DEFAULT_PROVIDER: Readonly<Record<string, string>> = {
  claude: "anthropic",
  codex: "openai",
  vertex: "vertex",
  antigravity: "google",
};

/** The provider of `tool`: its `usage.routes` entry, else its default, else the tool name itself. */
export function providerOf(tool: string, config: Config): string {
  return config.usage?.routes?.[tool] ?? DEFAULT_PROVIDER[tool] ?? tool;
}
