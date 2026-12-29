import { randomUUID } from "node:crypto";
import {
  constants,
  mkdir,
  open,
  opendir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../../core/clock.ts";
import { err, type Result } from "../../core/result.ts";
import type { RunOutput } from "../../core/run.ts";
import type { HqCall, TransportError } from "../../remote/transport.ts";
import {
  type LocalRelayRequest,
  type RelayRequest,
  readLocalRelayRequest,
  readRelayRequest,
} from "./relay-request.ts";

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Reply = Result<RunOutput, TransportError>;

/** How a mailbox is read and what answers a request in it. */
type Mailbox<R> = {
  readonly read: (path: string) => Promise<R | null>;
  readonly serve: (request: R) => Promise<Reply>;
  /** Read by path and hold the folder: the first folder seen must stay the folder at the path. */
  readonly byPath: boolean;
  /** How many requests are served at once. */
  readonly concurrency: number;
};

/**
 * Handle one file from a mailbox dedicated to this worker process and launch attempt.
 * The mailbox is never reused after a worker restart. Request claims stay in memory
 * outside the sandbox. A lost response is an uncertain result, never a retry.
 */
function relayWorker<R>(
  directory: string,
  mailbox: Mailbox<R>,
  isCurrent: () => boolean | Promise<boolean>,
  verify: () => Promise<void>,
) {
  const claimed = new Set<string>();
  const run = async (id: string): Promise<void> => {
    if (!REQUEST_ID.test(id) || claimed.has(id)) return;
    claimed.add(id);
    const request = await mailbox.read(join(directory, `${id}.request`));
    // A folder swapped in after the first check must not have its request answered.
    await verify();
    let result: Reply;
    if (request === null) {
      result = err({ kind: "invalid-request", detail: "invalid Codex relay request" });
    } else if (await isCurrent()) {
      result = await mailbox.serve(request);
    } else {
      result = err({
        kind: "invalid-request",
        detail: "the Codex Engineer attempt is no longer current",
      });
    }
    await verify();
    const pending = join(directory, `${randomUUID()}.pending`);
    await writeFile(pending, JSON.stringify(result), { flag: "wx", mode: 0o600 });
    try {
      await rename(pending, join(directory, `${id}.response`));
    } finally {
      await unlink(pending).catch(() => {});
    }
  };
  return { run, has: (id: string) => claimed.has(id) };
}

/** Give the reader the lifetime of one supervised process. */
async function withMailbox<R>(
  staging: string,
  mailbox: Mailbox<R>,
  isCurrent: () => boolean | Promise<boolean>,
  clock: Clock,
  launch: (mailbox: string, signal: AbortSignal) => Promise<number>,
): Promise<number> {
  // Keep the launch mailbox inside the assignment's managed staging directory.
  const path = join(staging, `relay-${randomUUID()}`);
  await mkdir(path, { mode: 0o700 });
  // Pin the directory before the sandbox starts. The sandbox can rename its
  // writable entries but that must never redirect worker reads or writes.
  const pinned = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  const first = await pinned.stat();
  let stopped = false;
  const address = mailbox.byPath ? path : `/proc/self/fd/${pinned.fd}`;
  const verify = async (): Promise<void> => {
    if (!mailbox.byPath) return;
    const now = await stat(path).catch(() => null);
    if (now === null || now.dev !== first.dev || now.ino !== first.ino)
      throw new Error("the relay mailbox is not the folder that was opened");
  };
  const handle = relayWorker(address, mailbox, () => !stopped && isCurrent(), verify);
  const abort = new AbortController();
  const reader = consumeMailbox(address, handle, abort.signal, clock, mailbox.concurrency, verify);
  try {
    const child = launch(path, abort.signal);
    // A reader error must be visible at the launcher, even if the child is still running.
    return await Promise.race([
      child,
      reader.then(() => {
        throw new Error("Codex relay stopped before the Engineer exited");
      }),
    ]);
  } finally {
    stopped = true;
    abort.abort();
    // An in-flight authenticated request can finish, but the reader takes no more requests.
    await reader.catch(() => {});
    await pinned.close();
    await rm(path, { recursive: true, force: true });
  }
}

/** The mailbox of `codex-relay`: read through the open folder, one request at a time. */
export function withRelayMailbox(
  staging: string,
  call: HqCall,
  isCurrent: () => boolean | Promise<boolean>,
  clock: Clock,
  launch: (mailbox: string, signal: AbortSignal) => Promise<number>,
): Promise<number> {
  return withMailbox<RelayRequest>(
    staging,
    {
      read: readRelayRequest,
      serve: (request) =>
        call(request.args, {
          timeoutMs: request.timeoutMs,
          ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
        }),
      byPath: false,
      concurrency: 1,
    },
    isCurrent,
    clock,
    launch,
  );
}

/** At most this many requests of `devd relay` run at once. */
const LOCAL_RELAY_CONCURRENCY = 4;

/**
 * The mailbox of `devd relay`: read by path, with the device and inode of the folder
 * compared at each read (the `/proc` address does not exist on macOS). A folder that
 * changed stops the relay.
 */
export function withLocalRelayMailbox(
  staging: string,
  serve: (request: LocalRelayRequest) => Promise<Reply>,
  isCurrent: () => boolean | Promise<boolean>,
  clock: Clock,
  launch: (mailbox: string, signal: AbortSignal) => Promise<number>,
): Promise<number> {
  return withMailbox<LocalRelayRequest>(
    staging,
    {
      read: readLocalRelayRequest,
      serve,
      byPath: true,
      concurrency: LOCAL_RELAY_CONCURRENCY,
    },
    isCurrent,
    clock,
    launch,
  );
}

type Handle = {
  readonly run: (id: string) => Promise<void>;
  readonly has: (id: string) => boolean;
};

/** The id of a request file, or null for any other entry. */
function requestId(entry: { isFile(): boolean; name: string }): string | null {
  return entry.isFile() && entry.name.endsWith(".request")
    ? entry.name.slice(0, -".request".length)
    : null;
}

/** Start each new request of the folder; one waits here until fewer than `limit` run. */
async function scanMailbox(
  address: string,
  handle: Handle,
  signal: AbortSignal,
  limit: number,
  verify: () => Promise<void>,
  inflight: Set<Promise<void>>,
): Promise<void> {
  for await (const entry of await opendir(address)) {
    const id = requestId(entry);
    if (signal.aborted) return;
    if (id === null || handle.has(id)) continue;
    while (inflight.size >= limit && !signal.aborted) await Promise.race(inflight);
    if (signal.aborted) return;
    await verify();
    const running: Promise<void> = handle
      .run(id)
      .catch(() => {})
      .finally(() => inflight.delete(running));
    inflight.add(running);
  }
}

async function consumeMailbox(
  address: string,
  handle: Handle,
  signal: AbortSignal,
  clock: Clock,
  limit: number,
  verify: () => Promise<void>,
): Promise<void> {
  const inflight = new Set<Promise<void>>();
  try {
    while (!signal.aborted) {
      await verify();
      await scanMailbox(address, handle, signal, limit, verify, inflight);
      if (!signal.aborted) await clock.sleep(50);
    }
  } finally {
    await Promise.allSettled([...inflight]);
  }
}
