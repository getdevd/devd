import type { CliDeps } from "../../src/cli/deps.ts";
import { run } from "../../src/core/run.ts";

/**
 * The `exec` of a test that has a cloud machine but does not look at the cloud: a `gcloud`
 * call fails at once with exit 1, as on a host with no sign-in, and each other command runs
 * for real. The real `gcloud` starts Python twice for each call, which costs about a second.
 */
export const noGcloudExec: NonNullable<CliDeps["exec"]> = async (req, deps) => {
  if (req.cmd !== "gcloud") return run({ ...req, timeoutMs: req.timeoutMs }, deps);
  return {
    ok: true,
    value: {
      pid: 0,
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "gcloud: no credentials",
      truncated: false,
      durationMs: 0,
    },
  };
};
