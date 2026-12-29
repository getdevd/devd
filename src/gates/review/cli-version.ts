import type { ReviewTool } from "../../core/config.ts";
import type { Result } from "../../core/result.ts";
import {
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../../core/run.ts";

type Exec = (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;

/** The first version number in the output of `<tool> --version`, e.g. `0.159.2` or `2.1.330`. */
function parseCliVersion(stdout: string): string | null {
  return /\d+\.\d+\.\d+(?:[-.\w]*)?/.exec(stdout)?.[0] ?? null;
}

/**
 * The CLI version of a review tool, read once per process from `<tool> --version`. A tool with
 * no CLI (`vertex`, `openrouter`) and a failed call give null.
 */
export function cliVersionReader(exec: Exec | undefined, deps: RunDeps) {
  const start = exec ?? run;
  const seen = new Map<string, Promise<string | null>>();
  return (tool: ReviewTool): Promise<string | null> => {
    if (tool !== "claude" && tool !== "codex") return Promise.resolve(null);
    let v = seen.get(tool);
    if (v === undefined) {
      v = start(
        { cmd: tool, args: ["--version"], purpose: `review: ${tool} version`, timeoutMs: 15_000 },
        deps,
      )
        .then((r) => (r.ok && r.value.exitCode === 0 ? parseCliVersion(r.value.stdout) : null))
        .catch(() => null);
      seen.set(tool, v);
    }
    return v;
  };
}
