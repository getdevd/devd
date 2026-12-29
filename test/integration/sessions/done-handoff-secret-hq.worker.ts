/**
 * The detached call's side of a worker handoff: it builds the call to HQ from its own env, as
 * `devd` does, and sends one command to an HQ that refuses a session id without the secret
 * that hashes to the stored one. Prints `accepted` or `refused`. Env: DEVD_TEST_HASH, the
 * sha256 the HQ stores for the session. The process ends at once and holds no timer.
 */
import { hqCallFor } from "../../../src/cli/hq-call.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import type { ExecOptions, TransportError } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith } from "../../helpers/hq-world.ts";
import { removeTempDirs } from "../../helpers/tmp.ts";

class EnforcingHq extends HqWorld {
  override async exec(
    machine: string,
    argv: readonly string[],
    opts: ExecOptions,
  ): Promise<Result<RunOutput, TransportError>> {
    const secret = opts.stdin?.replace(/\n$/, "") ?? "";
    if (secret === "" || hashSessionSecret(secret) !== process.env.DEVD_TEST_HASH) {
      process.stdout.write("refused\n");
      return err({ kind: "spawn-failed", executable: "devd", detail: "refused" });
    }
    process.stdout.write("accepted\n");
    return super.exec(machine, argv, opts);
  }
}

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
const home = homeWith({ hq: HQ_SSH });
env.HOME = home;
const clock = new FakeClock(1);
const deps = depsFor(
  { home, clock, env, transport: new EnforcingHq(clock) },
  () => {},
  () => {},
);
await hqCallFor(deps)?.(["inbox"], { timeoutMs: 5_000 });
removeTempDirs();
