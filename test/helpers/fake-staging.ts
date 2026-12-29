import type { ServerWebSocket } from "bun";
import { z } from "zod";

/** What the fake staging stack answers; each field is one step the command can fail at. */
export type FakeStagingOptions = {
  readonly signinStatus?: number;
  readonly meStatus?: number;
  readonly guest?: boolean;
  readonly secret: string;
  readonly token: string;
  readonly linkKey: string;
  /** The access and refresh storage keys of the page; default: the two of the integration test. */
  readonly keys?: readonly [string, string];
};

const Call = z.object({
  id: z.number(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()),
});
const DEFAULT_KEYS = ["acmeco_access_token", "acmeco_refresh_token"];

/**
 * One fake server that is the staging API, the web origin and a Chrome DevTools endpoint.
 * It records each request so a test can check what the command sent.
 */
export function fakeStaging(opts: FakeStagingOptions) {
  const KEYS = opts.keys ?? DEFAULT_KEYS;
  const signins: { secret: string | null; body: unknown }[] = [];
  const removed: string[] = [];
  const navigated: string[] = [];
  const meAuth: (string | null)[] = [];
  const targetContexts: string[] = [];
  const seen = { signins, removed, navigated, meAuth, contexts: 0, targetContexts };
  const page = { path: "/", polls: -1 };
  const storage = new Map<string, string>(KEYS.map((k) => [k, "old"]));
  let origin = "";

  /** The key that the expression reads with localStorage.getItem; the access key if none. */
  function askedKey(expr: string): string | undefined {
    const asked = /localStorage\.getItem\(("(?:[^"\\]|\\.)*")\)/.exec(expr)?.[1];
    return asked === undefined ? KEYS[0] : String(JSON.parse(asked));
  }

  /** The answer to Runtime.evaluate: the page, its storage and the app leaving /auth/magic. */
  function evaluate(expr: string): unknown {
    if (expr.includes("readyState")) return { result: { value: `${origin}|complete` } };
    if (expr.includes("removeItem")) {
      for (const key of KEYS.filter((k) => expr.includes(k))) {
        storage.delete(key);
        seen.removed.push(key);
      }
      return { result: { value: "cleared" } };
    }
    // The app leaves /auth/magic and stores the session after a few polls.
    page.polls = page.polls >= 0 ? page.polls + 1 : page.polls;
    if (page.polls > 2) {
      page.path = "/";
      storage.set(KEYS[0] ?? "", opts.token);
    }
    // The token is whatever the key the page asks for holds, so a wrong key reads null.
    const state = { p: page.path, o: origin, t: storage.get(askedKey(expr) ?? "") ?? null };
    return { result: { value: JSON.stringify(state) } };
  }

  /** The answer to one DevTools call. */
  function devtools(method: string, params: Record<string, unknown>): unknown {
    if (method === "Target.createBrowserContext") {
      seen.contexts += 1;
      return { browserContextId: "c1" };
    }
    if (method === "Target.createTarget") {
      seen.targetContexts.push(String(params.browserContextId ?? ""));
      return { targetId: "t1" };
    }
    if (method === "Target.attachToTarget") return { sessionId: "s1" };
    if (method === "Page.navigate") {
      seen.navigated.push(String(params.url));
      page.path = "/auth/magic";
      page.polls = 0;
      return {};
    }
    return evaluate(String(params.expression ?? ""));
  }

  async function http(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/json/version") {
      return Response.json({ webSocketDebuggerUrl: `${origin.replace("http", "ws")}/devtools/x` });
    }
    if (url.pathname === "/auth/staging-agent-sign-in") {
      seen.signins.push({
        secret: req.headers.get("x-staging-agent-secret"),
        body: await req.json(),
      });
      if (opts.signinStatus !== undefined && opts.signinStatus !== 200) {
        return new Response("no", { status: opts.signinStatus });
      }
      return Response.json({
        signin_url: `${origin}/auth/magic?k=${opts.linkKey}`,
        token: opts.token,
        expires_at: "2026-12-11T00:00:00Z",
      });
    }
    if (url.pathname === "/auth/me") {
      seen.meAuth.push(req.headers.get("authorization"));
      if (opts.meStatus !== undefined && opts.meStatus !== 200) {
        return new Response("no", { status: opts.meStatus });
      }
      return Response.json({ email: "agent+t@example.test", is_guest: opts.guest ?? false });
    }
    return new Response("ok");
  }

  const server: Bun.Server<undefined> = Bun.serve<undefined>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (new URL(req.url).pathname.startsWith("/devtools/")) {
        return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
      }
      return http(req);
    },
    websocket: {
      message(ws: ServerWebSocket<undefined>, raw): void {
        const call = Call.parse(JSON.parse(String(raw)));
        ws.send(JSON.stringify({ id: call.id, result: devtools(call.method, call.params) }));
      },
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    link: `${origin}/auth/magic?k=${opts.linkKey}`,
    seen,
    stop: () => server.stop(true),
  };
}
