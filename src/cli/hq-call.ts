import { join } from "node:path";
import { type ZodType, z } from "zod";
import type { Clock } from "../core/clock.ts";
import { devdHome, loadConfig } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { RunOutput } from "../core/run.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { LATEST_SCHEMA_VERSION } from "../core/store.ts";
import { HQ_PROTOCOL } from "../core/version.ts";
import { callerOf } from "../messages/address.ts";
import {
  type HqCall,
  sshTransport,
  type Transport,
  type TransportError,
} from "../remote/transport.ts";
import { relayCall } from "../sessions/codex/relay-client.ts";
import { CODEX_ENGINEER_VARIABLE, CODEX_VERIFIER_VARIABLE } from "../sessions/runner.ts";
import { SESSION_SECRET_VARIABLE } from "../sessions/secret.ts";
import { type CliDeps, EXIT_HQ_MISMATCH } from "./deps.ts";
import { type HqAhead, hqSpeaks, isAhead, noteRefusal } from "./hq-ahead.ts";
import {
  HQ_OPS,
  type HqOps,
  HqPing,
  hqOpOf,
  RESUME_POLICY_PROBE,
  type WorkerResumePolicy,
} from "./hq-ops.ts";
import { callerEnv } from "./session-project.ts";

/** The alias the one-machine list gives HQ. The ssh transport reads no other meaning from it. */
const HQ_REACH = "hq";

/**
 * What the remote shell runs first: a non-interactive ssh shell on HQ does not have
 * `~/.local/bin`, where `devd` is installed, on its PATH.
 */
const WITH_LOCAL_BIN = ["sh", "-c", 'PATH="$HOME/.local/bin:$PATH"; exec "$@"', "sh"];

/**
 * The same, for a caller with a session secret: the secret arrives on stdin, so it is never
 * in the remote command line, where `ps` on HQ would show it.
 */
const WITH_SECRET_ON_STDIN = [
  "sh",
  "-c",
  'PATH="$HOME/.local/bin:$PATH"; IFS= read -r DEVD_SESSION_SECRET && export DEVD_SESSION_SECRET && exec "$@"',
  "sh",
];

/** The variables that make HQ resolve the same caller as the worker's session. */
const CALLER_VARS: readonly string[] = [
  "DEVD_SESSION_ID",
  "DEVD_ROLE",
  "DEVD_CARD",
  "DEVD_PROJECT",
  "DEVD_HQ_KEY",
];

/**
 * A variable of the caller. A detached call has the session's identity under
 * `DEVD_HANDOFF_*` names, so it reaches HQ as the same caller as the session.
 */
function callerVar(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const own = env[name];
  if (own !== undefined && own !== "") return own;
  if (name !== "DEVD_SESSION_ID" && name !== "DEVD_ROLE" && name !== "DEVD_CARD") return own;
  return env[`DEVD_HANDOFF_${name.slice(5)}`];
}

export type { HqCall } from "../remote/transport.ts";

/** One line for a failure of the path to HQ. */
export function describeHqError(e: TransportError): string {
  switch (e.kind) {
    case "timeout":
      return `HQ did not answer in ${e.timeoutMs} ms`;
    case "unknown-machine":
      return `unknown machine ${e.machine}`;
    case "spawn-failed":
      return `cannot start ${e.executable}: ${e.detail}`;
    default:
      return e.detail;
  }
}

/**
 * The argv prefixes a worker sends to HQ: every `viaHq` name, the `card` forwards, the hooks,
 * the Engineer's owner-prompt hand-off, `proof`'s forwards, `ship`'s `inbox`, `done`'s `ask`
 * and every `hqStore` call. HQ's gate for a worker-key call and `hqCallFor` read this one list.
 */
export const WORKER_VERBS: readonly (readonly string[])[] = [
  ["ack"],
  ["answer"],
  ["ask"],
  ["card"],
  ["design"],
  ["digest"],
  ["gap", "resource", "add"],
  ["hook"],
  ["hq", "owner-prompt"],
  ["hq", "codex-publish"],
  ["hq", "codex-block"],
  ["hq", "codex-done"],
  ["hq-store"],
  ["inbox"],
  ["messages"],
  ["owner"],
  ["owner-need"],
  ["pmv", "report-stdin"],
  ["staging", "failed-stdin"],
  ["staging", "observe"],
  ["staging", "receipt"],
  ["tell"],
  ["waiting"],
];

/** True when `argv` starts with one of the `WORKER_VERBS`. */
export function isWorkerVerb(argv: readonly string[]): boolean {
  return WORKER_VERBS.some((verb) => verb.every((word, i) => argv[i] === word));
}

/**
 * `argv` as run on a worker for a call that HQ starts there: the remote shell finds `devd`,
 * `DEVD_HQ_KEY` names the key HQ issued, and its secret comes on stdin, never on the command line.
 */
export function keyedWorkerCall(
  key: { readonly key: string; readonly secret: string },
  argv: readonly string[],
): { readonly argv: string[]; readonly stdin: string } {
  return {
    argv: [...WITH_SECRET_ON_STDIN, "env", `DEVD_HQ_KEY=${key.key}`, ...argv],
    stdin: `${key.secret}\n`,
  };
}

/**
 * The call to HQ built from the `hq` block of the config; null without one. It needs no
 * session. Every call carries the protocol and schema version of this binary.
 */
export function hqCallFor(deps: CliDeps): HqCall | null {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok || config.value.hq === undefined) return null;
  const mailbox = deps.env.DEVD_CODEX_RELAY_DIRECTORY;
  const exchange =
    mailbox &&
    deps.env.DEVD_ROLE === "engineer" &&
    (deps.env[CODEX_ENGINEER_VARIABLE] === "1" || deps.env[CODEX_VERIFIER_VARIABLE] === "1")
      ? relayCall(mailbox, deps.clock)
      : null;
  const target = config.value.hq;
  const transport: Transport =
    deps.transport ??
    sshTransport({
      machines: () => ({ [HQ_REACH]: { ssh: target } }),
      home,
      clock: deps.clock,
      // The local log may be outside the caller's sandbox. A completed remote call
      // (including a mutation) must still return its result when that log is read-only.
      logger: new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock, {
        warnOnce: true,
      }),
      exec: deps.exec,
    });
  const box = deps.hqAhead;
  return async (args, opts) => {
    if (!isWorkerVerb(args))
      return err({
        kind: "invalid-request",
        detail: `devd ${args[0] ?? ""} is not a call a worker may send to HQ`,
      });
    const vars = callerVars(deps.env);
    // HQ already refused this process for a newer schema: it refuses every call the same way.
    if (box?.ahead != null) return ok(noteRefusal(box, args, box.ahead.reply));
    const extra = Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const secret = callerVar(deps.env, SESSION_SECRET_VARIABLE) ?? "";
    const res =
      exchange !== null
        ? await exchange(args, opts)
        : await transport.exec(
            HQ_REACH,
            [
              ...(secret === "" ? WITH_LOCAL_BIN : WITH_SECRET_ON_STDIN),
              "env",
              ...vars,
              ...extra,
              "devd",
              ...args,
            ],
            { timeoutMs: opts.timeoutMs, ...stdinOf(secret, opts.stdin) },
          );
    return box === undefined ? res : noteIfAhead(box, args, res);
  };
}

/** The caller's vars HQ reads, then the protocol and schema version of this binary. */
function callerVars(env: CliDeps["env"]): string[] {
  return [
    ...CALLER_VARS.flatMap((name) => {
      const value = callerVar(env, name);
      return value === undefined || value === "" ? [] : [`${name}=${value}`];
    }),
    `DEVD_HQ_PROTOCOL=${HQ_PROTOCOL}`,
    `DEVD_HQ_SCHEMA=${LATEST_SCHEMA_VERSION}`,
  ];
}

/** The stdin of the call: the session secret on its first line, then the caller's text. */
function stdinOf(secret: string, stdin: string | undefined): { stdin?: string } {
  if (secret === "" && stdin === undefined) return {};
  return { stdin: `${secret === "" ? "" : `${secret}\n`}${stdin ?? ""}` };
}

/** Notes a refusal from a newer HQ in the box and gives the caller's reply; other replies pass. */
function noteIfAhead(
  box: HqAhead,
  args: readonly string[],
  res: Result<RunOutput, TransportError>,
): Result<RunOutput, TransportError> {
  if (!res.ok || res.value.exitCode !== EXIT_HQ_MISMATCH) return res;
  const hq = hqSpeaks(res.value.stderr);
  if (hq === null || !isAhead(hq)) return res;
  box.ahead = { ...hq, reply: res.value };
  return ok(noteRefusal(box, args, res.value));
}

/**
 * The call to HQ for a command that runs in a session on a worker: the config has `hq`
 * and `DEVD_SESSION_ID` or `DEVD_HQ_KEY` is set. A command HQ started here outside a session (`hqRun`) gets
 * the call too. Null on HQ, or outside both; the command then runs on the local store.
 */
export function hqCallOf(deps: CliDeps): HqCall | null {
  if (
    deps.hqRun !== true &&
    (callerVar(deps.env, "DEVD_SESSION_ID") ?? "") === "" &&
    (deps.env.DEVD_HQ_KEY ?? "") === ""
  )
    return null;
  return hqCallFor(deps);
}

/** Why `hqStore` did not return a value. */
export type HqStoreError =
  | { readonly kind: "unknown-op"; readonly message: string }
  | { readonly kind: "bad-input"; readonly message: string }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "bad-reply"; readonly message: string }
  | { readonly kind: "transport"; readonly message: string; readonly cause?: TransportError }
  | {
      readonly kind: "failed";
      readonly message: string;
      readonly exitCode?: number | null;
      readonly stderr?: string;
    }
  | { readonly kind: "hq-down"; readonly message: string }
  | { readonly kind: "may-have-run"; readonly message: string };

/** The longest one `devd hq-store` call may take. */
export const HQ_STORE_MS = 30_000;

/** The waits before the retries of an idempotent op, in ms. */
const RETRY_WAITS_MS: readonly number[] = [2_000, 5_000, 15_000];

type Failure = HqStoreError & { readonly unreachable?: true };

const bad = (message: string): Failure => ({ kind: "bad-reply", message });

/** Reads the reply of `devd hq-store`: one JSON line, `{ok:true,value}` or `{ok:false,reason}`. */
function readEnvelope(stdout: string): Result<unknown, Failure> {
  const text = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (text === "" || text.includes("\n")) return err(bad("HQ did not answer with one line"));
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err(bad("HQ did not answer with JSON"));
  }
  const reply = z.record(z.string(), z.unknown()).safeParse(json);
  if (!reply.success) return err(bad("the HQ reply is not an object"));
  const body = reply.data;
  if (body.ok === true) {
    if (!Object.hasOwn(body, "value")) return err(bad("the HQ reply has no value"));
    return ok(body.value);
  }
  if (body.ok === false) {
    if (typeof body.reason !== "string") return err(bad("the HQ reply has no reason"));
    return err({ kind: "refused", message: body.reason });
  }
  return err(bad("the HQ reply has no ok"));
}

/** One try of the call: the checked value, or why not. */
async function tryHqStore(
  call: HqCall,
  argv: readonly string[],
  output: ZodType,
): Promise<Result<unknown, Failure>> {
  let res: Awaited<ReturnType<HqCall>>;
  try {
    res = await call(argv, { timeoutMs: HQ_STORE_MS });
  } catch (e) {
    return err({ kind: "transport", message: e instanceof Error ? e.message : String(e) });
  }
  if (!res.ok) {
    const failure: Failure = {
      kind: "transport",
      message: describeHqError(res.error),
      cause: res.error,
    };
    return err(res.error.kind === "unreachable" ? { ...failure, unreachable: true } : failure);
  }
  if (res.value.exitCode !== 0) {
    const detail = res.value.stderr.trim();
    return err({
      kind: "failed",
      message: `devd hq-store exited ${res.value.exitCode ?? "without a code"}${detail === "" ? "" : `: ${detail}`}`,
      exitCode: res.value.exitCode,
      stderr: detail,
    });
  }
  const value = readEnvelope(res.value.stdout);
  if (!value.ok) return value;
  try {
    const checked = output.safeParse(value.value);
    return checked.success
      ? ok(checked.data)
      : err(bad(`the HQ value does not fit: ${z.prettifyError(checked.error)}`));
  } catch (e) {
    return err(bad(`the HQ value cannot be checked: ${e instanceof Error ? e.message : e}`));
  }
}

/** Distinguish an approved central row from permission to check an existing local approval. */
export async function workerLegacyAdmission(
  deps: CliDeps,
  store: Store,
  row: Pick<SessionRow, "session_id" | "card_id" | "project">,
): Promise<z.infer<typeof WorkerResumePolicy> | "unavailable"> {
  const caller = callerOf(callerEnv(deps.env), store);
  if (!caller.ok || caller.value.kind === "key") return "refused";
  if (caller.value.kind === "session") {
    const actor = store.getSession(caller.value.from);
    if (
      actor?.role !== "engineer" ||
      actor.card_id !== row.card_id ||
      actor.project !== row.project
    )
      return "refused";
  }
  const call = hqCallFor(deps);
  if (call === null) return "refused";
  const answer = await tryHqStore(
    (args, opts) =>
      call(args, {
        ...opts,
        env: {
          [RESUME_POLICY_PROBE]: JSON.stringify({
            session: row.session_id,
            card: row.card_id,
            project: row.project,
          }),
        },
      }),
    ["hq-store", "ping", "{}"],
    HqPing,
  );
  if (answer.ok) return HqPing.parse(answer.value).worker_resume_policy ?? "refused";
  return answer.error.unreachable === true ? "unavailable" : "refused";
}

/**
 * Runs the op `name` on HQ with `devd hq-store`. The descriptor in `ops` says whether the op
 * is idempotent and which schemas the input and the value must fit. Never throws.
 *
 * An idempotent op is retried when HQ is `unreachable`, after 2 s, 5 s and 15 s. Any other
 * op is not: `unreachable` can follow a lost reply, so the op may have run.
 */
export async function hqStore(
  call: HqCall,
  clock: Clock,
  ops: HqOps = HQ_OPS,
  name: string,
  input: unknown,
): Promise<Result<unknown, HqStoreError>> {
  const op = hqOpOf(ops, name);
  if (op === undefined) return err({ kind: "unknown-op", message: `no HQ op named ${name}` });
  let json: string | undefined;
  try {
    const checked = op.input.safeParse(input);
    if (!checked.success)
      return err({ kind: "bad-input", message: z.prettifyError(checked.error) });
    // What goes on the wire is the parsed value. HQ parses it again with the same
    // schema, so an input schema must give the same value when it parses its own output.
    json = JSON.stringify(checked.data);
  } catch (e) {
    return err({ kind: "bad-input", message: e instanceof Error ? e.message : String(e) });
  }
  if (json === undefined)
    return err({ kind: "bad-input", message: "the input cannot be encoded as JSON" });
  const argv = ["hq-store", name, json];
  for (let attempt = 0; ; attempt++) {
    const res = await tryHqStore(call, argv, op.output);
    if (res.ok) return res;
    const { unreachable, ...failure } = res.error;
    if (unreachable !== true) return err(failure);
    if (!op.idempotent)
      return err({
        kind: "may-have-run",
        message: `the HQ call failed and may have run: ${failure.message}`,
      });
    const wait = RETRY_WAITS_MS[attempt];
    if (wait === undefined) return err({ kind: "hq-down", message: "HQ down, retry" });
    await clock.sleep(wait);
  }
}
