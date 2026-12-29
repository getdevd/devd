import { AsyncLocalStorage } from "node:async_hooks";
import { err, ok, type Result } from "../core/result.ts";
import type { GitRunner } from "../vcs/git.ts";
import type { SnapshotReply, WorkerCallError, WorkerClient } from "./worker.ts";

/** The classes one pass counts its outside calls in (one `pass_calls` record). */
export type CallClass =
  | "snapshot_first"
  | "snapshot_after_write"
  | "live"
  | "kept"
  | "older_worker"
  | "login"
  | "small_ssh"
  | "tracker"
  | "other";

/** The count of each class. */
export type CallCounts = Record<CallClass, number>;

/** How a machine's first read of the pass ended. */
export type FirstRead = "snapshot" | "no_answer" | "older_worker";

type ScanOk = Extract<
  Awaited<ReturnType<NonNullable<WorkerClient["scan"]>>>,
  { ok: true }
>["value"] & {
  result: "ok";
};
type VerifyLiveOk = { readonly result: "live"; readonly running: boolean };
type Snap = Extract<SnapshotReply, { result: "ok" }>;
type SnapSession = Snap["sessions"][number];

/** What a snapshot fetch gives: the reply, or why the machine gave none. */
type Fetched =
  | { readonly kind: "ok"; readonly snap: Snap; readonly byId: ReadonlyMap<string, SnapSession> }
  | { readonly kind: "error"; readonly error: WorkerCallError }
  | { readonly kind: "older" };

type MachineReads = {
  /** Grows at each write to the machine: a snapshot fetched before it is not used after. */
  gen: number;
  /** True once this pass has fetched (or tried) a snapshot of the machine. */
  fetched: boolean;
  snap: Promise<Fetched> | null;
  /** A machine that gave no answer or is too old keeps that answer for the pass. */
  settled: Fetched | null;
  live: ReturnType<WorkerClient["live"]> | null;
  first: FirstRead | null;
};

/** The read in a scope that must not come from the snapshot or an earlier live answer. */
const fresh = new AsyncLocalStorage<true>();

/**
 * Runs `read` as its own call at its present point: it is never answered from the snapshot or
 * from an earlier live call. Used by the reads that exist to see a change over time (the second
 * status read of the gone check, the idle check after a stop claim).
 */
export const freshRead = <T>(read: () => Promise<T>): Promise<T> => fresh.run(true, read);

/** What a snapshot call gave, as the pass keeps it. */
function classify(res: Result<SnapshotReply, WorkerCallError>): Fetched {
  if (!res.ok)
    return res.error.kind === "unknown-verb"
      ? { kind: "older" }
      : { kind: "error", error: res.error };
  const reply = res.value;
  if (reply.result !== "ok")
    return { kind: "error", error: { kind: "bad-reply", detail: reply.reason } };
  return { kind: "ok", snap: reply, byId: new Map(reply.sessions.map((s) => [s.session_id, s])) };
}

/** The scan reply the snapshot holds for `ids`, or undefined when it lacks one of them. */
function scanFrom(
  snap: Snap,
  byId: ReadonlyMap<string, SnapSession>,
  ids: readonly string[],
  lines: number,
): ScanOk | undefined {
  if (lines > snap.lines) return undefined;
  const sessions: ScanOk["sessions"] = [];
  for (const id of ids) {
    const s = byId.get(id);
    if (s === undefined) return undefined;
    const pane = s.pane?.result === "ok" ? { ...s.pane, text: tail(s.pane.text, lines) } : s.pane;
    sessions.push({
      session_id: s.session_id,
      status: s.status,
      ...(s.activity === undefined ? {} : { activity: s.activity }),
      ...(s.idle === undefined ? {} : { idle: s.idle }),
      ...(pane === undefined ? {} : { pane }),
    });
  }
  return { result: "ok", sessions };
}

/** The first-read outcome a snapshot answer is. */
function firstOf(got: Fetched): FirstRead {
  if (got.kind === "ok") return "snapshot";
  return got.kind === "older" ? "older_worker" : "no_answer";
}

/** A pane read from a snapshot that holds `held` lines, or undefined when it holds too few. */
function paneFrom(
  pane: SnapSession["pane"],
  lines: number,
  held: number,
): NonNullable<SnapSession["pane"]> | undefined {
  if (pane === undefined || lines > held) return undefined;
  return pane.result === "ok" ? { ...pane, text: tail(pane.text, lines) } : pane;
}

/** Whether git's arguments are the read of the worktree head: `rev-parse HEAD`. */
const isHeadRead = (args: readonly string[]): boolean =>
  args.length === 2 && args[0] === "rev-parse" && args[1] === "HEAD";

/** The git commands that change a repository: a machine's snapshot ends after one. */
const MUTATING_GIT = new Set([
  "checkout",
  "switch",
  "reset",
  "rebase",
  "merge",
  "commit",
  "pull",
  "clean",
  "worktree",
  "fetch",
  "clone",
]);

/** The most pane lines a snapshot holds. */
const SNAPSHOT_PANE_LINES = 200;

/** The text of the last `lines` lines of a pane that was read with more. */
function tail(text: string, lines: number): string {
  const all = text.split("\n");
  return all.length <= lines ? text : all.slice(all.length - lines).join("\n");
}

export type PassReadsDeps = {
  /** Asks one machine for its snapshot. */
  readonly fetch: NonNullable<WorkerClient["snapshot"]>;
  /** The longest one snapshot may take, in ms. */
  readonly timeoutMs: number;
  /** Where each session's turns of the machine are read from, by session id. */
  readonly sinceOf?: (machine: string) => Readonly<Record<string, number>>;
  /** Called once for a machine whose devd does not know the snapshot verb. */
  readonly onOlder?: (machine: string) => void;
};

/**
 * What one `devd poll` pass reads of its machines, read once. A snapshot of a machine holds
 * the pure reads of the pass (the unit status, pane, activity, usage and worktree head of each
 * session, load, disk and verify liveness); every stage reads from it through `wrap`. A write
 * to the machine ends its snapshot and its live answer, so a later read sees the state after
 * the write. Nothing is kept across passes: the object lives for one pass.
 */
export class PassReads {
  readonly #deps: PassReadsDeps;
  readonly #machines = new Map<string, MachineReads>();
  readonly #counts = new Map<CallClass, number>();

  constructor(deps: PassReadsDeps) {
    this.#deps = deps;
  }

  count(cls: CallClass, n = 1): void {
    this.#counts.set(cls, (this.#counts.get(cls) ?? 0) + n);
  }

  counts(): CallCounts {
    const n = (cls: CallClass) => this.#counts.get(cls) ?? 0;
    return {
      snapshot_first: n("snapshot_first"),
      snapshot_after_write: n("snapshot_after_write"),
      live: n("live"),
      kept: n("kept"),
      older_worker: n("older_worker"),
      login: n("login"),
      small_ssh: n("small_ssh"),
      tracker: n("tracker"),
      other: n("other"),
    };
  }

  /** The outcome of the first read of each machine that was read in this pass. */
  firstReads(): ReadonlyMap<string, FirstRead> {
    const out = new Map<string, FirstRead>();
    for (const [machine, m] of this.#machines) if (m.first !== null) out.set(machine, m.first);
    return out;
  }

  #of(machine: string): MachineReads {
    let m = this.#machines.get(machine);
    if (m === undefined) {
      m = { gen: 0, fetched: false, snap: null, settled: null, live: null, first: null };
      this.#machines.set(machine, m);
    }
    return m;
  }

  /** Asks every machine for its snapshot at once; ends when all have answered or failed. */
  async prefetch(machines: readonly string[]): Promise<void> {
    await Promise.all(machines.map((machine) => this.#snapshot(machine)));
  }

  /** A write to the machine: its snapshot and its live answer no longer hold. */
  wrote(machine: string): void {
    const m = this.#of(machine);
    m.gen++;
    m.snap = null;
    m.live = null;
    // A machine that gave no answer is asked once more after a write: the write reached it.
    m.settled = m.settled?.kind === "older" ? m.settled : null;
  }

  /** A claim of the machine's stop: the next live call is its own. */
  claimed(machine: string): void {
    this.#of(machine).live = null;
  }

  /** The snapshot of the machine: the one in hand, else one new fetch. */
  #snapshot(machine: string): Promise<Fetched> {
    const m = this.#of(machine);
    if (m.settled !== null) return Promise.resolve(m.settled);
    if (m.snap !== null) return m.snap;
    const gen = m.gen;
    const cls: CallClass = m.fetched ? "snapshot_after_write" : "snapshot_first";
    const first = !m.fetched;
    m.fetched = true;
    this.count(cls);
    const sent: Promise<Fetched> = this.#ask(machine).then((got) => {
      if (first) m.first = firstOf(got);
      if (got.kind === "older") this.#deps.onOlder?.(machine);
      // An answer that came after a write is not kept for later reads.
      if (gen === m.gen && got.kind !== "ok") m.settled = got;
      return got;
    });
    m.snap = sent;
    return sent;
  }

  /** One snapshot call; a throw is a machine that gave no answer. */
  async #ask(machine: string): Promise<Fetched> {
    try {
      return classify(
        await this.#deps.fetch(
          machine,
          SNAPSHOT_PANE_LINES,
          this.#deps.timeoutMs,
          this.#deps.sinceOf?.(machine),
        ),
      );
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return { kind: "error", error: { kind: "no-answer", detail } };
    }
  }

  /** One call as its own, counted in `cls`. */
  #single<T>(cls: CallClass, call: () => T): T {
    this.count(cls);
    return call();
  }

  #scan(scan: NonNullable<WorkerClient["scan"]>): NonNullable<WorkerClient["scan"]> {
    return async (machine, ids, lines) => {
      if (fresh.getStore() === true) return this.#single("kept", () => scan(machine, ids, lines));
      const got = await this.#snapshot(machine);
      if (got.kind === "error") return err(got.error);
      const held = got.kind === "ok" ? scanFrom(got.snap, got.byId, ids, lines) : undefined;
      if (held !== undefined) return ok(held);
      return this.#single(got.kind === "older" ? "older_worker" : "other", () =>
        scan(machine, ids, lines),
      );
    };
  }

  #verifyLive(
    call: NonNullable<WorkerClient["verifyLive"]>,
  ): NonNullable<WorkerClient["verifyLive"]> {
    return async (machine, card) => {
      if (fresh.getStore() === true) return this.#single("kept", () => call(machine, card));
      const got = await this.#snapshot(machine);
      if (got.kind === "error") return err(got.error);
      if (got.kind === "ok" && got.snap.verify_checked.includes(card)) {
        const reply: VerifyLiveOk = {
          result: "live",
          running: got.snap.verify_live.includes(card),
        };
        return ok(reply);
      }
      return this.#single(got.kind === "older" ? "older_worker" : "other", () =>
        call(machine, card),
      );
    };
  }

  /** Answers from the snapshot, else from `single` as its own counted call. */
  async #read<T>(
    machine: string,
    fromSnap: (snap: Snap, byId: ReadonlyMap<string, SnapSession>) => T | undefined,
    single: () => Promise<Result<T, WorkerCallError>>,
  ): Promise<Result<T, WorkerCallError>> {
    if (fresh.getStore() === true) return this.#single("kept", single);
    const got = await this.#snapshot(machine);
    if (got.kind === "error") return err(got.error);
    const value = got.kind === "ok" ? fromSnap(got.snap, got.byId) : undefined;
    if (value !== undefined) return ok(value);
    return this.#single(got.kind === "older" ? "older_worker" : "other", single);
  }

  /** A write: the machine's snapshot ends before the call and after it. */
  async #write<T>(machine: string, call: () => Promise<T>): Promise<T> {
    this.wrote(machine);
    this.count("other");
    try {
      return await call();
    } finally {
      this.wrote(machine);
    }
  }

  /** The first live call of a machine is its own; a later one with no write between shares it. */
  #live(inner: WorkerClient): WorkerClient["live"] {
    return (machine, timeoutMs) => {
      const m = this.#of(machine);
      if (fresh.getStore() === true) {
        // A fresh read follows a claim: the answer before it no longer holds, and the answer
        // of this call is not kept for later callers either, who send their own.
        m.live = null;
        return this.#single("kept", () => inner.live(machine, timeoutMs)).finally(() => {
          m.live = null;
        });
      }
      if (m.live !== null) return m.live;
      this.count("live");
      const gen = m.gen;
      const sent: ReturnType<WorkerClient["live"]> = inner.live(machine, timeoutMs).then((res) => {
        // Only an answer, and only one no write came after, is shared.
        if ((!res.ok || gen !== m.gen) && m.live === sent) m.live = null;
        return res;
      });
      m.live = sent;
      return sent;
    };
  }

  /**
   * The disk use of the machine from its snapshot: null for a machine that gave no answer (its
   * disk is unknown for the pass), undefined when the snapshot holds none, so the caller reads
   * it by its own call.
   */
  async diskOf(
    machine: string,
  ): Promise<{ percent: number; availableBytes: number } | null | undefined> {
    if (fresh.getStore() === true) return undefined;
    const got = await this.#snapshot(machine);
    if (got.kind === "error") return null;
    const disk = got.kind === "ok" ? got.snap.disk : null;
    if (disk === null) return undefined;
    return { percent: disk.percent, availableBytes: disk.available_bytes };
  }

  /**
   * The git runner of a machine, reading the worktree head of a session from the snapshot. A
   * command that changes a repository ends the snapshot of the machine; any other command
   * runs as its own call.
   */
  git(machine: string, inner: GitRunner): GitRunner {
    return async (req) => {
      const verb = req.args[0];
      if (verb !== undefined && MUTATING_GIT.has(verb)) this.wrote(machine);
      const head = isHeadRead(req.args) ? await this.#headOf(machine, req.cwd) : undefined;
      if (head !== undefined) return ok({ exitCode: 0, stdout: `${head}\n`, stderr: "" });
      return inner(req);
    };
  }

  /** The worktree head the snapshot holds for the session that works in `cwd`. */
  async #headOf(machine: string, cwd: string): Promise<string | undefined> {
    if (fresh.getStore() === true) return undefined;
    const got = await this.#snapshot(machine);
    if (got.kind !== "ok") return undefined;
    for (const s of got.byId.values()) {
      const at =
        s.status.result === "unknown" || s.status.result === "failed" ? null : s.status.cwd;
      if (at === cwd && s.head != null) return s.head;
    }
    return undefined;
  }

  /** The verbs a client may lack, each wrapped when it has it. */
  #optional(inner: WorkerClient): Partial<WorkerClient> {
    const { scan, verifyLive, sweep, adopt, checkRun, baseCheck, messages } = inner;
    const write = <T>(machine: string, call: () => Promise<T>) => this.#write(machine, call);
    return {
      ...(scan === undefined ? {} : { scan: this.#scan(scan) }),
      ...(messages === undefined
        ? {}
        : {
            messages: (
              machine: string,
              id: string,
              since: number | undefined,
              timeoutMs?: number,
            ) =>
              this.#read(
                machine,
                (_s, byId) => {
                  const held = byId.get(id);
                  const asked = since ?? null;
                  return held?.messages !== undefined && (held.messages_since ?? null) === asked
                    ? held.messages
                    : undefined;
                },
                () => messages(machine, id, since, timeoutMs),
              ),
          }),
      ...(verifyLive === undefined ? {} : { verifyLive: this.#verifyLive(verifyLive) }),
      ...(sweep === undefined
        ? {}
        : { sweep: (machine: string, id: string) => write(machine, () => sweep(machine, id)) }),
      ...(adopt === undefined
        ? {}
        : {
            adopt: (machine: string, req: Parameters<typeof adopt>[1]) =>
              write(machine, () => adopt(machine, req)),
          }),
      ...(checkRun === undefined
        ? {}
        : {
            checkRun: (machine: string, req: Parameters<typeof checkRun>[1]) =>
              write(machine, () => checkRun(machine, req)),
          }),
      ...(baseCheck === undefined
        ? {}
        : {
            baseCheck: (machine: string, req: Parameters<typeof baseCheck>[1]) =>
              write(machine, () => baseCheck(machine, req)),
          }),
    };
  }

  /** The client `inner` reads through the snapshots of this pass. */
  wrap(inner: WorkerClient): WorkerClient {
    const read = <T>(
      machine: string,
      fromSnap: (snap: Snap, byId: ReadonlyMap<string, SnapSession>) => T | undefined,
      single: () => Promise<Result<T, WorkerCallError>>,
    ) => this.#read(machine, fromSnap, single);
    const write = <T>(machine: string, call: () => Promise<T>) => this.#write(machine, call);
    const part = <K extends "activity" | "idle" | "pane" | "usage" | "buckets">(
      byId: ReadonlyMap<string, SnapSession>,
      id: string,
      key: K,
    ): SnapSession[K] | undefined => byId.get(id)?.[key];

    const wrapped: WorkerClient = {
      ...inner,
      status: (machine, id) =>
        read(
          machine,
          (_s, byId) => byId.get(id)?.status,
          () => inner.status(machine, id),
        ),
      activity: (machine, id) =>
        read(
          machine,
          (_s, byId) => part(byId, id, "activity"),
          () => inner.activity(machine, id),
        ),
      idle: (machine, id) =>
        read(
          machine,
          (_s, byId) => part(byId, id, "idle"),
          () => inner.idle(machine, id),
        ),
      usage: (machine, id, timeoutMs) =>
        read(
          machine,
          (_s, byId) => part(byId, id, "usage"),
          () => inner.usage(machine, id, timeoutMs),
        ),
      pane: (machine, id, lines, styled) =>
        styled === true
          ? this.#single("other", () => inner.pane(machine, id, lines, styled))
          : read(
              machine,
              (snap, byId) => paneFrom(part(byId, id, "pane"), lines, snap.lines),
              () => inner.pane(machine, id, lines, styled),
            ),
      live: this.#live(inner),
      ...this.#optional(inner),
      start: (machine, req) => write(machine, () => inner.start(machine, req)),
      stop: (machine, id) => write(machine, () => inner.stop(machine, id)),
      keys: (machine, id, keys) => write(machine, () => inner.keys(machine, id, keys)),
      resume: (machine, ...rest) => write(machine, () => inner.resume(machine, ...rest)),
      stopUnit: (machine, id, timeoutMs) =>
        write(machine, () => inner.stopUnit(machine, id, timeoutMs)),
      login: (machine, timeoutMs, runner) =>
        this.#single("login", () => inner.login(machine, timeoutMs, runner)),
      buckets: (machine, id, timeoutMs) =>
        read(
          machine,
          (_s, byId) => part(byId, id, "buckets"),
          () => inner.buckets(machine, id, timeoutMs),
        ),
    };
    return wrapped;
  }
}
