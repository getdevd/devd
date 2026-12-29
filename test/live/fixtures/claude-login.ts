import { exec } from "../../helpers/cli.ts";

/** What `claude` prints when it rejects the login (and only that). */
const LOGIN_REJECTED =
  /Please run \/login|Not logged in|Invalid API key|OAuth token has expired|Missing API key/i;

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * A live test calls this before it starts a real Claude session. It runs one short
 * `claude -p` with `env` and returns when that works. It throws, never skips, when the
 * login is unusable: "no usable Claude login" for a login rejection, and
 * "claude preflight failed" for any other failure, so an unrelated error cannot pass
 * for a missing login.
 */
export async function requireClaudeLogin(
  env: Record<string, string>,
  opts?: { readonly timeoutMs?: number },
): Promise<void> {
  const out = await exec({
    cmd: "claude",
    args: ["-p", "reply ok"],
    purpose: "test: check that the Claude login works",
    timeoutMs: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env,
  }).catch((e: unknown) => {
    // exec throws only when the process could not start (no such executable).
    throw new Error(`claude preflight failed: ${e instanceof Error ? e.message : String(e)}`);
  });
  if (out.exitCode === 0 && !out.timedOut) return;
  const output = `${out.stdout}${out.stderr}`.trim();
  if (!out.timedOut && out.exitCode !== null && LOGIN_REJECTED.test(output)) {
    throw new Error(`no usable Claude login (CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR ?? ""})`);
  }
  const how = out.timedOut ? "timed out" : `exit ${out.exitCode ?? out.signal}`;
  throw new Error(`claude preflight failed: ${how}: ${output}`);
}
