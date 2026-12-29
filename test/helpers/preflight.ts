import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MachineProbe } from "../../src/sessions/machine.ts";

/** Every tool a spawn needs, and loginctl: a PATH where all machine checks find their tool. */
const PRESENT = ["git", "gh", "claude", "codex", "shellcheck", "gitleaks", "loginctl"];

export const whichAll = (command: string): string | null =>
  PRESENT.includes(command) ? `/usr/bin/${command}` : null;

/** The version tests give the running devd, and the fake devd on the session PATH prints. */
export const TEST_VERSION = "9.9.9";

/** A fake Linux host with the claude login and linger on, unless overridden. */
export function fakeProbe(over: Partial<MachineProbe> = {}): MachineProbe {
  return {
    platform: "linux",
    user: "tester",
    cores: 8,
    memory_gib: 32,
    claudeInstalled: async () => true,
    claudeLoggedIn: async () => true,
    linger: async () => "Linger=yes\n",
    credentialsSize: () => null,
    freeDiskBytes: () => 50 * 2 ** 30,
    toolVersion: async () => ({ exitCode: 0, output: "1.0.0" }),
    bunVersion: async () => ({ exitCode: 0, output: "1.4.3" }),
    sandboxHost: async () => ({ ok: true }),
    devdVersion: async () => ({ exitCode: 0, output: TEST_VERSION }),
    ...over,
  };
}

/** Writes the repo config a primary checkout keeps out of git. */
export function writeRepoConfig(repoDir: string, over: Record<string, unknown> = {}): string {
  const path = join(repoDir, ".devd", "config.json");
  mkdirSync(join(repoDir, ".devd"), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      lint: ["sh", "-c", "exit 0"],
      test: ["sh", "-c", "exit 0"],
      test_report: ".devd/junit.xml",
      ...over,
    }),
  );
  return path;
}
