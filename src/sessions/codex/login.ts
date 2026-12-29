import { type RunDeps, run } from "../../core/run.ts";
import { sessionBaseEnv } from "../runner.ts";

/** Inspect the worker's own Codex login without a model call or the caller's API keys. */
export async function codexLoggedIn(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: RunDeps,
  exec = run,
): Promise<boolean> {
  const result = await exec(
    {
      cmd: "codex",
      args: ["login", "status"],
      env: { ...sessionBaseEnv(env), CODEX_HOME: home },
      purpose: "session: check Codex worker login",
      timeoutMs: 3_000,
    },
    deps,
  );
  return result.ok && result.value.exitCode === 0;
}
