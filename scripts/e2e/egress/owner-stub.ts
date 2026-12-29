/**
 * A loopback owner transport for the egress run: `POST /send` answers ok, and
 * `POST /receive` waits for the asked timeout and answers no replies. It lets the listener
 * unit run (it starts only when `owner_push.transport_url` is set) with no outside host.
 *
 * usage: bun owner-stub.ts <port>
 */
import { systemClock } from "../../../src/core/clock.ts";

const port = Number(process.argv[2]);
if (!Number.isInteger(port)) throw new Error("usage: owner-stub.ts <port>");

function waitMs(ms: number): Promise<void> {
  return new Promise((done) => {
    systemClock.timer(ms, done);
  });
}

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/send") return Response.json({ ok: true, id: 1 });
    if (path === "/receive") {
      const body: unknown = await req.json().catch(() => ({}));
      const asked =
        typeof body === "object" && body !== null && "timeout" in body ? Number(body.timeout) : 0;
      await waitMs(Math.min(Math.max(asked, 0), 5) * 1000);
      return Response.json({ ok: true, replies: [], next: null });
    }
    return new Response("not found", { status: 404 });
  },
});
