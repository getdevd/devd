import { type Clock, systemClock } from "../core/clock.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { SessionBuckets, SessionUsage } from "../core/store.ts";
import type { ProbeLiveRequest, WorkerCallError, WorkerClient } from "../remote/worker.ts";
import type {
  MessageReader,
  PaneReading,
  ScanReads,
  SessionError,
  SessionRef,
  SessionRunner,
  SessionStatus,
  StopOutcome,
  StopPath,
} from "./runner.ts";

function probeRuntime(
  session: SessionRef,
): Pick<ProbeLiveRequest, "runtime" | "native_session_id"> | null {
  if (!["remote", "claude", "codex"].includes(session.runtime)) return null;
  const runtime = session.launchRunner ?? (session.runtime === "codex" ? "codex" : "claude");
  if (runtime === "claude") return { runtime };
  return session.nativeSessionId === undefined
    ? null
    : { runtime, native_session_id: session.nativeSessionId };
}

/** SSH cancellation kills the local transport child. The worker also bounds its own reads;
 * disconnect alone does not promise remote process termination. */
async function strictRemote(
  machine: string,
  client: WorkerClient,
  session: SessionRef,
  opts: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  clock: Clock,
  probeCurrent: ((session: SessionRef) => boolean) | undefined,
): Promise<Result<boolean, SessionError>> {
  const fail = (detail: string) => err<SessionError>({ kind: "status-failed", detail });
  const runtime = probeRuntime(session);
  if (
    !Number.isFinite(opts.timeoutMs) ||
    opts.timeoutMs <= 0 ||
    session.startedAtMs === undefined ||
    !Number.isFinite(session.startedAtMs) ||
    session.attemptHash === undefined ||
    runtime === null ||
    client.probeLive === undefined ||
    !probeCurrent?.(session)
  )
    return fail("strict probe is unavailable or its identity/budget is invalid");
  const limit = Math.min(5_000, opts.timeoutMs);
  const end = clock.now() + limit;
  const controller = new AbortController();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  const cancel = clock.timer(limit, () => controller.abort());
  try {
    const res = await client.probeLive(
      machine,
      {
        session_id: session.sessionId,
        name: session.name,
        ...runtime,
        handle: session.handle,
        attempt_hash: session.attemptHash,
        timeout_ms: Math.max(1, end - clock.now()),
      },
      signal,
    );
    if (signal.aborted || clock.now() >= end) return fail("strict probe cancelled or timed out");
    if (!res.ok) return fail(callDetail(res.error));
    const value = res.value;
    if (value.result !== "ok") return fail(value.reason);
    if (value.session_id !== session.sessionId || value.attempt_hash !== session.attemptHash)
      return fail("strict probe reply belongs to another session or attempt");
    return probeCurrent(session)
      ? ok(value.live)
      : fail("strict probe attempt changed during observation");
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    cancel();
    controller.abort();
  }
}

type Kind =
  | "status-failed"
  | "usage-failed"
  | "idle-failed"
  | "pane-failed"
  | "keys-failed"
  | "stop-failed"
  | "sweep-failed"
  | "resume-failed";

/** What `call` writes for a worker that answers no-pane. */
const NO_PANE_SAID = "the worker said no-pane";

function callDetail(error: WorkerCallError): string {
  switch (error.kind) {
    case "not-run":
      return `the call did not run: ${error.detail}`;
    case "no-answer":
      return `no answer: ${error.detail}`;
    case "bad-reply":
      return `bad reply: ${error.detail}`;
    case "unknown-verb":
      return error.detail;
  }
}

/**
 * The runner for sessions on another machine: each verb is one worker call. Any answer
 * other than a clear one is an error, so HQ never records an exit from a machine's silence.
 * `usage` and `idle` read the transcript on the machine; a session with no transcript
 * answers null. `activity` reads the machine's tmux pane and process list. `_local` is the runner for HQ's own sessions; a remote session never uses it.
 */
export function runnerFor(
  machine: string,
  client: WorkerClient,
  _local: SessionRunner,
  clock: Clock = systemClock,
  probeCurrent?: (session: SessionRef) => boolean,
): SessionRunner {
  const fail = (kind: SessionError["kind"], detail: string) =>
    err<SessionError>({ kind, detail: `machine ${machine}: ${detail}` });
  const unsupported = (
    kind: "start-failed" | "detach-failed" | "once-failed" | "list-failed",
    what: string,
  ) => fail(kind, `${what} is not supported on a machine`);

  async function call<R extends { result: string }, T>(
    kind: Kind,
    reply: Promise<Result<R, WorkerCallError>>,
    pick: (r: R) => T | null,
  ): Promise<Result<T, SessionError>> {
    const res = await reply;
    if (!res.ok) return fail(kind, callDetail(res.error));
    const picked = pick(res.value);
    if (picked !== null) return ok(picked);
    const said = res.value;
    const detail = "reason" in said ? String(said.reason) : `the worker said ${said.result}`;
    // The worker answered, so the machine is reachable: only this session's read failed.
    if (kind === "usage-failed")
      return err<SessionError>({ kind, detail: `machine ${machine}: ${detail}`, answered: true });
    return fail(kind, detail);
  }

  // A null answer is a value for these two verbs, so `call` gets it boxed.
  const unboxed = <T, E>(res: Result<{ value: T }, E>): Result<T, E> =>
    res.ok ? ok(res.value.value) : res;

  // Each read maps a worker reply the same way whether it came from its own verb or from `scan`.
  async function statusOf(
    reply: Promise<Result<{ result: string }, WorkerCallError>>,
  ): Promise<Result<SessionStatus, SessionError>> {
    const res = await reply;
    if (res.ok && res.value.result === "unknown")
      return err<SessionError>({
        kind: "status-failed",
        detail: `machine ${machine}: the worker said unknown`,
        unknown: true,
      });
    return call<{ result: string }, SessionStatus>("status-failed", Promise.resolve(res), (r) =>
      r.result === "running" || r.result === "stopped" || r.result === "no-pane" ? r.result : null,
    );
  }

  const activityOf = (
    reply: Promise<
      Result<{ result: string; quiet_s?: number; tool_running?: boolean | null }, WorkerCallError>
    >,
  ) =>
    call<{ result: string; quiet_s?: number; tool_running?: boolean | null }, PaneReading>(
      "idle-failed",
      reply,
      (r) =>
        r.result === "ok" && r.quiet_s !== undefined
          ? { quiet_s: r.quiet_s, tool_running: r.tool_running ?? null }
          : null,
    );

  const idleOf = (
    reply: Promise<Result<{ result: string; idle_s?: number | null }, WorkerCallError>>,
  ) =>
    call<{ result: string; idle_s?: number | null }, { value: number | null }>(
      "idle-failed",
      reply,
      (r) => (r.result === "ok" ? { value: r.idle_s ?? null } : null),
    ).then(unboxed);

  async function paneOf(
    reply: Promise<Result<{ result: string; text?: string }, WorkerCallError>>,
  ): Promise<Result<string, SessionError>> {
    const res = await call<{ result: string; text?: string }, string>("pane-failed", reply, (r) =>
      r.result === "ok" && r.text !== undefined ? r.text : null,
    );
    if (res.ok || res.error.kind !== "pane-failed" || !res.error.detail.endsWith(NO_PANE_SAID))
      return res;
    return err({ ...res.error, gone: true });
  }

  /** A read the worker should have sent after the one before it, and did not. */
  const missing = (what: string) =>
    Promise.resolve(
      err<WorkerCallError>({ kind: "bad-reply", detail: `the reply has no ${what} read` }),
    );

  /** One session's part of a `scan` reply as reads, with the same stop rule the worker keeps. */
  async function scanReadsOf(g: {
    readonly session_id: string;
    readonly status: { result: string };
    readonly activity?:
      | { result: string; quiet_s?: number; tool_running?: boolean | null }
      | undefined;
    readonly idle?: { result: string; idle_s?: number | null } | undefined;
    readonly pane?: { result: string; text?: string } | undefined;
  }): Promise<ScanReads> {
    const sessionId = g.session_id;
    const answered = <T>(part: T | undefined, what: string) =>
      part === undefined ? missing(what) : Promise.resolve(ok(part));
    const status = await statusOf(Promise.resolve(ok(g.status)));
    if (!status.ok || status.value !== "running") return { sessionId, status };
    const activity = await activityOf(answered(g.activity, "activity"));
    if (!activity.ok) return { sessionId, status, activity };
    const idle = await idleOf(answered(g.idle, "idle"));
    if (!idle.ok) return { sessionId, status, activity, idle };
    const pane = await paneOf(answered(g.pane, "pane"));
    return { sessionId, status, activity, idle, pane };
  }

  const base: SessionRunner = {
    probeLive: (session, opts) => strictRemote(machine, client, session, opts, clock, probeCurrent),
    start: async () => unsupported("start-failed", "start"),
    machineSessions: async () => {
      const res = await client.live(machine);
      if (!res.ok) return fail("list-failed", callDetail(res.error));
      if (res.value.result !== "ok")
        return fail("list-failed", `the worker said ${res.value.result}`);
      return ok(res.value.sessions.map((s) => ({ sessionId: s.session_id, name: s.name })));
    },
    outsideWork: async () => unsupported("list-failed", "a listing of the machine"),
    detach: async () => unsupported("detach-failed", "detach"),
    once: async () => unsupported("once-failed", "a one-shot call"),
    status: (session) => statusOf(client.status(machine, session.sessionId)),
    stop: (session, report) =>
      call<{ result: string; path?: StopPath | undefined }, StopOutcome>(
        "stop-failed",
        client.stop(machine, session.sessionId),
        (r) => {
          if (r.path !== undefined) report?.(r.path);
          return r.result === "stopped"
            ? "stopped"
            : r.result === "already-gone"
              ? "already-ended"
              : null;
        },
      ),
    sweep: (session) =>
      call<{ result: string; killed?: number }, number>(
        "sweep-failed",
        client.sweep?.(machine, session.sessionId) ??
          Promise.resolve(err({ kind: "not-run", detail: "the worker client cannot sweep" })),
        (r) => (r.result === "swept" && r.killed !== undefined ? r.killed : null),
      ),
    resume: async (session, spec) => {
      const reply = await client.resume(
        machine,
        session.sessionId,
        spec.firstMessage,
        spec.cardText,
        spec.choice,
        spec.newConversationId,
        spec.reopened,
        spec.conversationGone,
      );
      if (reply.ok && reply.value.result === "failed" && reply.value.conversation_gone === true)
        return err<SessionError>({
          kind: "resume-failed",
          detail: `machine ${machine}: ${reply.value.reason}`,
          conversationGone: true,
        });
      // The worker started a process under a new secret, then the resume failed: HQ takes it.
      if (reply.ok && reply.value.result === "failed" && reply.value.secret_hash !== undefined)
        return err<SessionError>({
          kind: "resume-failed",
          detail: `machine ${machine}: ${reply.value.reason}`,
          liveSecretHash: reply.value.secret_hash,
        });
      return call<
        { result: string; secret_hash?: string | undefined },
        { secretHash: string; alreadyRunning: boolean }
      >("resume-failed", Promise.resolve(reply), (r) =>
        (r.result === "resumed" || r.result === "already-running") && r.secret_hash !== undefined
          ? { secretHash: r.secret_hash, alreadyRunning: r.result === "already-running" }
          : null,
      );
    },
    usage: (session, opts) =>
      call<{ result: string; usage?: SessionUsage | null }, { value: SessionUsage | null }>(
        "usage-failed",
        client.usage(machine, session.sessionId, opts?.timeoutMs),
        (r) => (r.result === "ok" ? { value: r.usage ?? null } : null),
      ).then(unboxed),
    buckets: (session, opts) =>
      call<{ result: string; buckets?: SessionBuckets | null }, { value: SessionBuckets | null }>(
        "usage-failed",
        client.buckets(machine, session.sessionId, opts?.timeoutMs),
        (r) => (r.result === "ok" ? { value: r.buckets ?? null } : null),
      ).then(unboxed),
    activity: (session) => activityOf(client.activity(machine, session.sessionId)),
    idle: (session) => idleOf(client.idle(machine, session.sessionId)),
    pane: (session, lines, paneOpts) =>
      paneOf(client.pane(machine, session.sessionId, lines, paneOpts?.styled)),
    scan: async (sessions, lines) => {
      const ids = sessions.map((s) => s.sessionId);
      const res =
        client.scan === undefined
          ? err<WorkerCallError>({ kind: "not-run", detail: "the worker client cannot scan" })
          : await client.scan(machine, ids, lines);
      // A worker too old for the verb read nothing: no session's state may change from it.
      if (!res.ok && res.error.kind === "unknown-verb")
        return fail("worker-too-old", callDetail(res.error));
      // A call that failed as a whole fails like the status read it replaces.
      if (!res.ok) return fail("status-failed", callDetail(res.error));
      if (res.value.result !== "ok") return fail("status-failed", res.value.reason);
      const got = res.value.sessions;
      // Each read must be the asked session's own, so an answer out of order is not used.
      if (got.length !== ids.length || got.some((g, i) => g.session_id !== ids[i]))
        return fail(
          "status-failed",
          callDetail({
            kind: "bad-reply",
            detail: "the reply does not answer each session in order",
          }),
        );
      const reads: ScanReads[] = [];
      for (const g of got) reads.push(await scanReadsOf(g));
      return ok(reads);
    },
    sendKeys: (session, keys) =>
      call<{ result: string }, void>(
        "keys-failed",
        client.keys(machine, session.sessionId, keys),
        (r) => (r.result === "ok" ? undefined : null),
      ),
  };

  // A machine too old for the verb sends no turns: HQ keeps what it has and reads again later.
  const reader: MessageReader = {
    messages: async (session, since) => {
      if (client.messages === undefined) return ok(null);
      const res = await client.messages(machine, session.sessionId, since);
      if (!res.ok && res.error.kind === "unknown-verb") return ok(null);
      if (!res.ok) return fail("usage-failed", callDetail(res.error));
      if (res.value.result !== "ok")
        return fail("usage-failed", `the worker said ${res.value.result}`);
      return ok(res.value.messages);
    },
  };
  return Object.assign(base, reader);
}
