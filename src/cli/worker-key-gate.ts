import { join } from "node:path";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { callerOf, workerKeyCall } from "../messages/address.ts";
import type { CliDeps } from "./deps.ts";
import { isWorkerVerb } from "./hq-call.ts";
import { bareCall, lateVerifyCall, OUTCOME_OPS } from "./hq-store.ts";

/** The exit code of a call that the worker-key gate refuses: the one sshd's gate script uses. */
export const EXIT_WORKER_KEY_REFUSED = 126;

type Env = Readonly<Record<string, string | undefined>>;

/** True for the exact argv `hq-store ping {}`: the version check of `devd doctor` on a worker. */
function isPingArgv(argv: readonly string[]): boolean {
  return argv.length === 3 && argv[0] === "hq-store" && argv[1] === "ping" && argv[2] === "{}";
}

/**
 * The first check of the entry point, before any code of the binary runs: over a worker key,
 * an argv that starts with none of the `WORKER_VERBS` is refused. Null when the call may go on.
 */
export function workerKeyArgvRefusal(argv: readonly string[], env: Env): string | null {
  if (!workerKeyCall(env) || isWorkerVerb(argv)) return null;
  return `devd: refused: devd ${argv[0] ?? ""} is not a call a worker key may send\n`;
}

/**
 * The gate of `main` for a call over a worker key. It opens HQ's store read-only, so a caller
 * that is not yet proven never creates, migrates or changes it. Null when the call may run;
 * else the refusal text, and the verb does not run.
 *
 * - `hq-store ping {}` with no session and no key passes (doctor);
 * - a key caller passes only for `hq-store`;
 * - a session passes only as an Engineer session, for the `WORKER_VERBS`.
 */
export function workerKeyRefusal(argv: readonly string[], deps: CliDeps): string | null {
  if (!workerKeyCall(deps.env)) return null;
  if (isPingArgv(argv) && bareCall(deps.env)) return null;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return refusal(describeConfigError(config.error));
  const opened = Store.openReadOnly(config.value.db_path ?? join(home, "devd.db"), deps.clock);
  if (!opened.ok) return refusal(describeStoreError(opened.error));
  try {
    return callRefusal(argv, deps.env, opened.value);
  } finally {
    opened.value.close();
  }
}

/** The JSON input of an `hq-store` call, or undefined when it does not parse. */
function parsedInput(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

const refusal = (why: string): string => `devd: refused: ${why}\n`;

/** The refusal of one proven or unproven caller on an open store, or null when it may run. */
function callRefusal(argv: readonly string[], env: Env, store: Store): string | null {
  const caller = callerOf(env, store, {
    retry:
      (argv[0] === "hq-store" && OUTCOME_OPS.includes(argv[1] ?? "")) ||
      (argv[0] === "hq" && (argv[1] === "codex-block" || argv[1] === "codex-done")),
    late: argv[0] === "hq-store" && lateVerifyCall(argv[1] ?? "", parsedInput(argv[2])),
  });
  if (!caller.ok) return refusal(caller.error);
  if (caller.value.kind === "key")
    return argv[0] === "hq-store" ? null : refusal("an HQ key may run hq-store only");
  if (caller.value.kind !== "session")
    return refusal("a call over a worker key is not from a session or an HQ key");
  if (store.getSession(caller.value.from)?.role !== "engineer")
    return refusal("a call over a worker key is for an Engineer session");
  return isWorkerVerb(argv) ? null : refusal(`devd ${argv[0] ?? ""} is not for a session here`);
}
