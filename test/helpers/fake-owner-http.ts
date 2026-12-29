import { z } from "zod";
/**
 * A fake owner transport server for the HTTP contract of `src/poll/owner-http.ts`:
 * `POST /send` and `POST /receive`. It numbers each sent text, keeps the replies the owner
 * posts, serves them from the cursor, and can start a new epoch (a transport that lost its state).
 */
export type SentText = {
  readonly id: number;
  readonly text: string;
  readonly buttons: boolean;
  readonly ask?: number;
  readonly replyTo?: number;
};

type Reply = {
  id: number;
  cursor: number;
  text: string | null;
  reply_to: number | null;
  message_id?: number;
  press?: { queryId: string; ask: number; answer: "Yes" | "No" };
};

export class FakeOwnerHttp {
  readonly sent: SentText[] = [];
  /** The `receive` calls served so far: the cursor each one named. */
  readonly cursors: unknown[] = [];
  /** The long-poll timeout (seconds) of each receive. */
  readonly timeouts: unknown[] = [];
  readonly #replies: Reply[] = [];
  #nextId = 100;
  #epoch = 1;
  #rewind: number | null = null;
  #server: ReturnType<typeof Bun.serve> | null = null;
  #sendFails = false;
  /** True: a send answers `{ok: true}` with no delivery id. */
  noIds = false;
  /** Runs before each send is answered: a test waits here; it throws for a 500, or returns `refuse` for `{ok: false}`. */
  /** Runs before each receive is answered. */
  onReceive: (() => void | Promise<void>) | null = null;
  onSend: ((text: string, route: string) => Promise<undefined | "refuse">) | null = null;

  /** The URL of the transport in a config. Unit tests reach it through `fetch`; no socket opens. */
  readonly url = "http://owner.test";

  /** The fetch of a test that has no sockets: it serves each request in the process. */
  readonly fetch: typeof fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      this.#handle(input instanceof Request ? input : new Request(String(input), init)),
    { preconnect: () => {} },
  );

  /** Opens a real server, for a test that runs a process: the URL of the config to write. */
  serve(): string {
    if (this.#server === null) this.#server = this.#start();
    return `http://127.0.0.1:${this.#server.port}`;
  }

  /** The owner posts a text; `replyTo` is the delivery id of the text it answers. */
  post(text: string, replyTo: number | null, extra: { messageId?: number } = {}): number {
    const id = this.#replies.length + 1;
    this.#replies.push({
      id,
      cursor: id + 1,
      text,
      reply_to: replyTo,
      ...(extra.messageId === undefined ? {} : { message_id: extra.messageId }),
    });
    return id;
  }

  /** The owner presses the Yes or No button of an ask. */
  press(ask: number, answer: "Yes" | "No"): number {
    const id = this.#replies.length + 1;
    this.#replies.push({
      id,
      cursor: id + 1,
      text: null,
      reply_to: null,
      press: { queryId: `q${id}`, ask, answer },
    });
    return id;
  }

  /** A new epoch; the next read starts from the first reply, as a transport that lost its state. */
  reconnect(): void {
    this.#epoch++;
    this.#rewind = 1;
  }

  failSends(fail: boolean): void {
    this.#sendFails = fail;
  }

  deliveryOf(text: string): number | undefined {
    return this.sent.find((s) => s.text === text)?.id;
  }

  stop(): void {
    this.#server?.stop(true);
    this.#server = null;
  }

  async #onSend(body: Record<string, unknown>, route: string): Promise<Response> {
    if (this.#sendFails) return new Response("down", { status: 503 });
    const refused = await this.onSend?.(String(body.text ?? ""), route).then(
      (verdict) => verdict === "refuse",
      () => null,
    );
    if (refused === null) return new Response("failed", { status: 500 });
    if (refused === true) return Response.json({ ok: false });
    const id = this.#nextId++;
    this.sent.push({
      id,
      text: String(body.text ?? ""),
      buttons: body.buttons === true,
      ...(typeof body.ask === "number" ? { ask: body.ask } : {}),
      ...(typeof body.reply_to === "number" ? { replyTo: body.reply_to } : {}),
    });
    return Response.json(this.noIds ? { ok: true } : { ok: true, id });
  }

  async #onReceive(body: Record<string, unknown>): Promise<Response> {
    this.cursors.push(body.cursor ?? null);
    this.timeouts.push(body.timeout);
    await this.onReceive?.();
    const cursor = typeof body.cursor === "number" ? body.cursor : 0;
    const from = this.#rewind ?? cursor;
    this.#rewind = null;
    const replies = this.#replies.filter((r) => r.id >= from);
    return Response.json({
      ok: true,
      replies,
      next: replies.at(-1)?.cursor ?? body.cursor ?? null,
      epoch: `epoch-${this.#epoch}`,
    });
  }

  async #handle(req: Request): Promise<Response> {
    // The last segment is the call; any segment before it names the route of a client.
    const segments = new URL(req.url).pathname.split("/").filter((x) => x !== "");
    const path = `/${segments.at(-1) ?? ""}`;
    const route = segments.slice(0, -1).join("/");
    const body = z
      .record(z.string(), z.unknown())
      .catch({})
      .parse(await req.json().catch(() => ({})));
    if (path === "/send") return this.#onSend(body, route);
    if (path === "/receive") return this.#onReceive(body);
    return new Response("not found", { status: 404 });
  }

  #start() {
    return Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.#handle(req),
    });
  }
}
