import { constants, open } from "node:fs/promises";
import { z } from "zod";
import { CODEX_PUBLICATION_TIMEOUT_MS } from "../../remote/worker.ts";

export const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_ARGUMENTS = 32;
const MAX_CALL_MS = 180_000;

/**
 * The caller supplies command data only. The worker must take the session identity,
 * attempt, credential, and coordinator destination from its trusted launch state.
 */
const RelayRequest = z
  .strictObject({
    args: z.array(z.string().max(MAX_REQUEST_BYTES)).min(1).max(MAX_ARGUMENTS),
    stdin: z.string().max(MAX_REQUEST_BYTES).optional(),
    timeoutMs: z.number().int().positive(),
  })
  .refine(({ args, timeoutMs }) => {
    const publication = args[0] === "hq" && args[1] === "codex-publish";
    return timeoutMs <= (publication ? CODEX_PUBLICATION_TIMEOUT_MS : MAX_CALL_MS);
  });

export type RelayRequest = z.infer<typeof RelayRequest>;

/**
 * The request of `devd relay`: a working directory and a time limit up to the publication
 * limit for every command. It carries no environment: the trusted side sets it.
 */
const LocalRelayRequest = z.strictObject({
  args: z.array(z.string().max(MAX_REQUEST_BYTES)).min(1).max(MAX_ARGUMENTS),
  cwd: z.string().min(1).max(MAX_REQUEST_BYTES),
  stdin: z.string().max(MAX_REQUEST_BYTES).optional(),
  timeoutMs: z.number().int().positive().max(CODEX_PUBLICATION_TIMEOUT_MS),
});

export type LocalRelayRequest = z.infer<typeof LocalRelayRequest>;

/** Read an untrusted `devd relay` request from a mailbox path without following a symlink. */
export async function readLocalRelayRequest(path: string): Promise<LocalRelayRequest | null> {
  const parsed = LocalRelayRequest.safeParse(await readRelayJson(path, MAX_REQUEST_BYTES));
  return parsed.success ? parsed.data : null;
}

/** Read an untrusted request from a worker-selected mailbox path without following a symlink. */
export async function readRelayRequest(path: string): Promise<RelayRequest | null> {
  const payload = await readRelayJson(path, MAX_REQUEST_BYTES);
  const parsed = RelayRequest.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

export async function readRelayJson(path: string, maxBytes: number): Promise<unknown> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) return null;
      const buffer = Buffer.alloc(Math.min(maxBytes, stat.size) + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > maxBytes) return null;
      return JSON.parse(buffer.subarray(0, offset).toString("utf8"));
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
