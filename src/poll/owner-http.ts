import { z } from "zod";
import { type Clock, systemClock } from "../core/clock.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { OwnerReply, OwnerTransport } from "./owner-transport.ts";

const DEADLINE_MS = 10_000;

const Sent = z.object({ ok: z.literal(true), id: z.number().int().optional() });

const Received = z.object({
  ok: z.literal(true),
  replies: z.array(
    z.object({
      id: z.number().int(),
      cursor: z.union([z.number(), z.string()]),
      text: z.string().nullable().optional(),
      reply_to: z.number().int().nullable().optional(),
      message_id: z.number().int().optional(),
      press: z.object({ ask: z.number().int(), answer: z.enum(["Yes", "No"]) }).optional(),
    }),
  ),
  next: z.union([z.number(), z.string()]).nullable().optional(),
  epoch: z.string().optional(),
});

/** One POST of JSON under a deadline; the body of a 2xx answer goes to `parse`. */
async function post<T>(
  fetchImpl: typeof fetch,
  clock: Clock,
  url: string,
  payload: unknown,
  parse: (json: unknown) => Result<T, string>,
  deadlineMs: number,
): Promise<Result<T, string>> {
  const abort = new AbortController();
  const cancel = clock.timer(deadlineMs, () => abort.abort());
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: abort.signal,
    });
    if (res.status < 200 || res.status > 299)
      return err(`owner transport answered status ${res.status}`);
    return parse(JSON.parse(await res.text()));
  } catch {
    return err(
      abort.signal.aborted
        ? "owner transport gave no answer in time"
        : "owner transport request failed",
    );
  } finally {
    cancel();
  }
}

/**
 * An `OwnerTransport` over HTTP, for any owner channel that serves these two calls.
 * `POST <url>/send` takes `{text, buttons, ask?, reply_to?}` and answers `{ok: true, id?}`.
 * `POST <url>/receive` takes `{cursor, timeout}` and answers `{ok: true, replies, next, epoch?}`;
 * each reply is `{id, cursor, text, reply_to, message_id?, press?}`.
 */
export function httpTransport(
  url: string,
  fetchImpl: typeof fetch,
  clock: Clock = systemClock,
): OwnerTransport {
  const base = url.replace(/\/+$/, "");
  return {
    send: (item) =>
      post(
        fetchImpl,
        clock,
        `${base}/send`,
        {
          text: item.text,
          buttons: item.buttons,
          ...(item.ask === undefined ? {} : { ask: item.ask }),
          ...(item.replyTo === undefined ? {} : { reply_to: item.replyTo }),
        },
        (json) => {
          const sent = Sent.safeParse(json);
          return sent.success ? ok(sent.data.id) : err("owner transport answer is not ok");
        },
        DEADLINE_MS,
      ),
    receive: (cursor, options) =>
      post(
        fetchImpl,
        clock,
        `${base}/receive`,
        { cursor, timeout: options?.timeoutS ?? 0 },
        (json) => {
          const got = Received.safeParse(json);
          if (!got.success) return err("owner transport answer is not ok");
          const replies: OwnerReply[] = got.data.replies.map((r) => ({
            id: r.id,
            cursor: r.cursor,
            text: r.text ?? null,
            replyTo: r.reply_to ?? null,
            ...(r.message_id === undefined ? {} : { messageId: r.message_id }),
            ...(r.press === undefined ? {} : { press: r.press }),
          }));
          return ok({ replies, next: got.data.next ?? cursor, epoch: got.data.epoch });
        },
        DEADLINE_MS + (options?.timeoutS ?? 0) * 1000,
      ),
  };
}
