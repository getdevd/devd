import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Clock } from "../../core/clock.ts";
import { err, type Result } from "../../core/result.ts";
import type { RunOutput } from "../../core/run.ts";
import type { HqCall, TransportError } from "../../remote/transport.ts";
import { type LocalRelayRequest, MAX_REQUEST_BYTES, readRelayJson } from "./relay-request.ts";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The response of `devd relay` may hold the output of a long command, up to its child cap twice. */
const MAX_LOCAL_RESPONSE_BYTES = 1024 * 1024 * 1024;
const DetailError = z.object({
  kind: z.enum(["invalid-request", "unreachable", "key-rejected", "host-key-changed"]),
  detail: z.string(),
});
const TransportErrorShape = z.union([
  DetailError,
  z.object({ kind: z.literal("timeout"), timeoutMs: z.number() }),
  z.object({ kind: z.literal("unknown-machine"), machine: z.string() }),
  z.object({ kind: z.literal("spawn-failed"), executable: z.string(), detail: z.string() }),
]);
const Response = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    value: z.object({
      pid: z.number(),
      exitCode: z.number().nullable(),
      signal: z.string().nullable(),
      timedOut: z.boolean(),
      stdout: z.string(),
      stderr: z.string(),
      truncated: z.boolean(),
      durationMs: z.number(),
    }),
  }),
  z.object({ ok: z.literal(false), error: TransportErrorShape }),
]);

/** Publish one request in the mailbox and wait for its response, or for the time limit. */
async function exchange(
  directory: string,
  clock: Clock,
  payload: object,
  timeoutMs: number,
  maxResponse = MAX_RESPONSE_BYTES,
): Promise<Result<RunOutput, TransportError>> {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES)
    return err({ kind: "invalid-request", detail: "relay request exceeds the size limit" });
  const id = randomUUID();
  const pending = join(directory, `${id}.outgoing`);
  const request = join(directory, `${id}.request`);
  const response = join(directory, `${id}.response`);
  try {
    await writeFile(pending, body, { flag: "wx", mode: 0o600 });
    await rename(pending, request);
  } catch {
    await unlink(pending).catch(() => {});
    return err({ kind: "unreachable", detail: "could not publish the Codex relay request" });
  }
  const deadline = performance.now() + timeoutMs;
  try {
    do {
      const parsed = Response.safeParse(await readRelayJson(response, maxResponse));
      if (parsed.success) return parsed.data;
      await clock.sleep(50);
    } while (performance.now() < deadline);
    return err({
      kind: "unreachable",
      detail: "Codex relay response was lost or timed out. Check the coordinator before retrying.",
    });
  } finally {
    await Promise.all([unlink(request).catch(() => {}), unlink(response).catch(() => {})]);
  }
}

export function relayCall(directory: string, clock: Clock): HqCall {
  return async (args, options) => {
    if (options.env !== undefined)
      return err({
        kind: "invalid-request",
        detail: "relay calls cannot set environment variables",
      });
    return exchange(
      directory,
      clock,
      { args, timeoutMs: options.timeoutMs, stdin: options.stdin },
      options.timeoutMs,
    );
  };
}

/** The call of `devd relay`: the command runs in the working directory of the request. */
export function localRelayCall(directory: string, clock: Clock) {
  return (request: LocalRelayRequest): Promise<Result<RunOutput, TransportError>> =>
    exchange(directory, clock, request, request.timeoutMs, MAX_LOCAL_RESPONSE_BYTES);
}
