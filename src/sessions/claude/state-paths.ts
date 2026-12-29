import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where Claude keeps its config folder and its login file; `writable` holds those that exist. */
export type ClaudeState = {
  readonly configDir: string;
  readonly loginFile: string;
  readonly writable: readonly string[];
};

/** The paths of Claude's own state under the home of `env`. */
export function claudeState(env: Readonly<Record<string, string | undefined>>): ClaudeState {
  const userHome = env.HOME ?? homedir();
  const configDir = env.CLAUDE_CONFIG_DIR ?? join(userHome, ".claude");
  const loginFile = join(userHome, ".claude.json");
  return {
    configDir,
    loginFile,
    writable: [configDir, loginFile].filter((p) => existsSync(p)),
  };
}
