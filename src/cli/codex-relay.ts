import { join } from "node:path";
import { devdHome, loadConfig } from "../core/config.ts";
import { err } from "../core/result.ts";
import { runToEnd } from "../core/run.ts";
import { Store } from "../core/store.ts";
import { withRelayMailbox } from "../sessions/codex/relay-worker.ts";
import { readCodexStagingRecord } from "../sessions/codex/staging-record.ts";
import { usesCodexSession } from "../sessions/ref.ts";
import { CODEX_ENGINEER_VARIABLE, CODEX_VERIFIER_VARIABLE } from "../sessions/runner.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../sessions/secret.ts";
import type { CliDeps } from "./deps.ts";
import { hqCallFor } from "./hq-call.ts";

export async function codexRelayCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const id = deps.env.DEVD_SESSION_ID;
  const secret = deps.env[SESSION_SECRET_VARIABLE];
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const ordinary = deps.env[CODEX_ENGINEER_VARIABLE] === "1";
  const verifier = deps.env[CODEX_VERIFIER_VARIABLE] === "1";
  if (!id || !secret || !config.ok || ordinary === verifier) return 2;
  const staging = await readCodexStagingRecord(join(home, "locks"), id, deps.cwd);
  if (!staging.ok || staging.value === null) return 2;
  const env = { ...deps.env };
  delete env.DEVD_CODEX_RELAY_DIRECTORY;
  const call = hqCallFor({ ...deps, env });
  const run = (mailbox?: string, signal?: AbortSignal) =>
    runToEnd(["codex", ...args], {
      cwd: deps.cwd,
      attached: true,
      env: {
        ...env,
        ...(mailbox === undefined ? {} : { DEVD_CODEX_RELAY_DIRECTORY: mailbox }),
      },
      ...(signal === undefined ? {} : { signal }),
    });
  if (call === null) return run();
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return 2;
  const attempt = hashSessionSecret(secret);
  try {
    return await withRelayMailbox(
      staging.value.directory,
      verifier
        ? (args, options) =>
            args.length === 4 &&
            args[0] === "pmv" &&
            args[1] === "report-stdin" &&
            args[2] === "--card" &&
            args[3] === env.DEVD_CARD
              ? call(args, options)
              : Promise.resolve(
                  err({
                    kind: "invalid-request",
                    detail: "the verifier relay only submits its own verdict",
                  }),
                )
        : call,
      () => {
        const row = store.value.getSession(id);
        return (
          row?.status === "running" &&
          row.cwd === deps.cwd &&
          (!verifier || row.card_id === env.DEVD_CARD) &&
          usesCodexSession(row) &&
          (row.verifier === true) === verifier &&
          row.tester !== true &&
          store.value.sessionSecretHash(id) === attempt
        );
      },
      deps.clock,
      run,
    );
  } finally {
    store.value.close();
  }
}
