import { type RunDeps, type RunRequest, run } from "../../core/run.ts";

/** Evaluation controller launch stays inside the runtime boundary. */
export function startEngineerEval(request: Omit<RunRequest, "cmd">, deps: RunDeps) {
  return run({ ...request, cmd: "claude" }, deps);
}

/** The launch flags that add a role file to the agent's system prompt. */
export function roleFileArgs(roleFile: string): string[] {
  return ["--append-system-prompt-file", roleFile];
}
