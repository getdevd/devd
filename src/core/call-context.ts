import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a process record says about the call that started it: the step of the tick or poll that
 * made the call and, when known, the session or card the call serves. It only labels records;
 * it changes no call.
 */
export type CallContext = {
  readonly step: string | null;
  readonly session?: string | null;
  /** True when `step` is only the default of a CLI command: any other step replaces it. */
  readonly byDefault?: boolean;
};

/** True when the context names a step that a wrapper or stage set, not a CLI default. */
export const hasOwnStep = (ctx: CallContext | undefined): boolean =>
  Boolean(ctx?.step) && ctx?.byDefault !== true;

const contexts = new AsyncLocalStorage<CallContext>();

/** The context the running code was called in, or undefined outside any. */
export const currentCallContext = (): CallContext | undefined => contexts.getStore();

/**
 * Runs `body` with `patch` laid over the outer context: a field the patch leaves out keeps the
 * outer value, so a nested call keeps the step of the stage that made it.
 */
export function inCallContext<T>(patch: Partial<CallContext>, body: () => T): T {
  const outer = contexts.getStore();
  return contexts.run(
    {
      step: patch.step ?? outer?.step ?? null,
      session: patch.session ?? outer?.session ?? null,
      byDefault:
        patch.step === undefined || patch.step === null
          ? outer?.byDefault === true
          : patch.byDefault === true,
    },
    body,
  );
}

/**
 * The verb of a remote command, from its argv alone: for `git` the first argument that is not
 * an option and not the value of `-C`; for `devd` the first argument; else the command name.
 */
export function verbOf(argv: readonly string[]): string {
  const [cmd = "", ...args] = argv;
  const name = cmd.slice(cmd.lastIndexOf("/") + 1);
  if (name === "devd") return args[0] ?? name;
  if (name !== "git") return name;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree") i++;
    else if (!a.startsWith("-")) return a;
  }
  return name;
}

/**
 * The variable that carries the step of a call to the process it starts on a worker. An older
 * worker ignores it, so no request field changes.
 */
export const CALL_STEP_VARIABLE = "DEVD_CALL_STEP";
const STEP = /^[A-Za-z0-9 :._-]{1,80}$/;

/** The step the environment carries, or null when it carries none or one that is not plain. */
export function stepOfEnv(env: Readonly<Record<string, string | undefined>>): string | null {
  const step = env[CALL_STEP_VARIABLE];
  return step !== undefined && STEP.test(step) ? step : null;
}

/**
 * Runs `body` as a CLI command. The step is the one the caller sent in the environment, else
 * `cli:<command>`; a step a wrapper or stage sets inside the body replaces it.
 */
export function inCliContext<T>(
  command: string,
  body: () => T,
  env: Readonly<Record<string, string | undefined>> = process.env,
): T {
  return hasOwnStep(contexts.getStore())
    ? body()
    : inCallContext({ step: stepOfEnv(env) ?? `cli:${command}`, byDefault: true }, body);
}
