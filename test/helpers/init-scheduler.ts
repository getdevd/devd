import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { ok } from "../../src/core/result.ts";
import type { RunRequest } from "../../src/core/run.ts";
import { fakeProbe } from "./preflight.ts";

/** Deps for the scheduler step of `devd init`: a fake systemctl, a found devd and no TTY. */
export function schedulerDeps(
  requests: RunRequest[] = [],
  failOn: string | null = null,
): Pick<CliDeps, "which" | "probe" | "exec" | "initLingerIo" | "initLinearIo"> {
  return {
    which: () => "/opt/bin/devd",
    probe: fakeProbe(),
    initLinearIo: {
      ask: async () => "",
      api: () => {
        throw new Error("no Linear call in this test");
      },
    },
    initLingerIo: { isTTY: () => false, confirm: async () => false },
    exec: async (req: RunRequest) => {
      requests.push(req);
      const bad = failOn !== null && (req.args ?? []).includes(failOn);
      return ok({
        pid: 1,
        exitCode: bad ? 1 : 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: bad ? "boom" : "",
        truncated: false,
        durationMs: 1,
      });
    },
  };
}

/** True for the output of the scheduler step, so report tests can leave it out. */
export function isSchedulerText(text: string): boolean {
  return text.startsWith("installed:") || text.includes("stops when you log out");
}

/** Writes the Claude user settings that accept bypass permissions mode, so `devd init` does not ask about it. */
export function acceptBypassMode(home: string): void {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ skipDangerousModePermissionPrompt: true }),
  );
}
