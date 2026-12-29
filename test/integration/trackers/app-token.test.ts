/** Linear calls as the OAuth app user: the real LinearClient against a local server. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type Connection } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import {
  openKeyFileConnection,
  openTlConnection,
  tlConnectionEnv,
} from "../../../src/trackers/cards.ts";
import { linearTrackerLogging } from "../../../src/trackers/linear.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the module inside the call, so a base without it fails by assertion, not by a load error. */
async function setLinearEndpoints(
  value: { tokenUrl: string; graphqlUrl?: string } | undefined,
): Promise<void> {
  const mod = await import("../../../src/trackers/app-token.ts").catch(() => null);
  expect(mod?.setLinearEndpointsForTests).toBeDefined();
  mod?.setLinearEndpointsForTests(value);
}

const KEY = "lin_api_SECRETKEY";
const SECRET = "client-secret-value";
const POLL_ENV = `LINEAR_KEY=${KEY}\nAPP_ID=client-id-value\nAPP_SECRET=${SECRET}\n`;
const STATES = { data: { teams: { nodes: [{ states: { nodes: [] } }] } } };
const AUTH = {
  errors: [{ message: "Authentication required, not authenticated" }],
};

const connection = (app: boolean, secretEnv = "APP_SECRET"): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "LINEAR_KEY",
  ...(app ? { app: { client_id_env: "APP_ID", client_secret_env: secretEnv } } : {}),
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});
const configOf = (conn: Connection, extra: object = {}): Config =>
  Config.parse({
    connections: { c: conn },
    projects: { p: { repo: "/r/o/p", connection: "c" } },
    ...extra,
  });

type Seen = { auth: string | null };
let server: ReturnType<typeof Bun.serve>;
let tokens: Record<string, string>[] = [];
let graphql: Seen[] = [];
/** The tokens the token endpoint hands out, in order; a number is an HTTP status. */
let tokenAnswers: (string | number)[] = [];
/** The tokens the GraphQL endpoint refuses. */
let refused = new Set<string>();

beforeEach(async () => {
  tokens = [];
  graphql = [];
  tokenAnswers = ["T1", "T2", "T3"];
  refused = new Set();
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/oauth/token") {
        tokens.push(Object.fromEntries(new URLSearchParams(await req.text())));
        const next = tokenAnswers.shift() ?? 500;
        return typeof next === "number"
          ? new Response("nope", { status: next })
          : Response.json({ access_token: next, expires_in: 2592000 });
      }
      const auth = req.headers.get("authorization");
      graphql.push({ auth });
      if (refused.has((auth ?? "").replace("Bearer ", "")))
        return Response.json(AUTH, { status: 400 });
      return Response.json(STATES);
    },
  });
  await setLinearEndpoints({
    tokenUrl: `http://127.0.0.1:${server.port}/oauth/token`,
    graphqlUrl: `http://127.0.0.1:${server.port}/graphql`,
  });
});
afterEach(async () => {
  await setLinearEndpoints(undefined);
  server.stop(true);
});

function home(pollEnv = POLL_ENV): string {
  const dir = tempDir();
  writeFileSync(join(dir, "poll.env"), pollEnv);
  return dir;
}

function tracker(
  conn: Connection,
  h: string,
  clock = new FakeClock(1_000_000),
  logger?: MemoryLogger,
) {
  const open = openTlConnection(
    configOf(conn),
    "p",
    { DEVD_ROLE: "tl" },
    h,
    linearTrackerLogging(logger, clock),
  );
  if (!open.ok) throw new Error(open.error.kind);
  return open.value;
}

describe("the app token", () => {
  test("1: one token request, then Bearer on the GraphQL request", async () => {
    const open = tracker(connection(true), home());
    expect((await open.tracker.states()).ok).toBe(true);
    expect(tokens).toEqual([
      {
        grant_type: "client_credentials",
        client_id: "client-id-value",
        client_secret: SECRET,
        scope: "read,write,issues:create,comments:create",
      },
    ]);
    expect(graphql).toEqual([{ auth: "Bearer T1" }]);
  });

  test("2: the cache serves a second tracker; fewer than 5 days left renews", async () => {
    const h = home();
    const clock = new FakeClock(1_000_000);
    await tracker(connection(true), h, clock).tracker.states();
    clock.advance(60 * 60 * 1000);
    await tracker(connection(true), h, clock).tracker.states();
    expect(tokens).toHaveLength(1);
    expect(graphql.at(-1)).toEqual({ auth: "Bearer T1" });
    expect(statSync(join(h, "linear-app-token", "c.json")).mode & 0o777).toBe(0o600);
    // 30 days of life; at 26 days the 4 days left are under the margin.
    clock.advance(26 * 24 * 60 * 60 * 1000);
    await tracker(connection(true), h, clock).tracker.states();
    expect(tokens).toHaveLength(2);
    expect(graphql.at(-1)).toEqual({ auth: "Bearer T2" });
  });

  test("3: no app, or an empty secret: the API key, no token request", async () => {
    await tracker(connection(false), home()).tracker.states();
    await tracker(
      connection(true),
      home(`LINEAR_KEY=${KEY}\nAPP_ID=x\nAPP_SECRET=\n`),
    ).tracker.states();
    expect(tokens).toHaveLength(0);
    expect(graphql).toEqual([{ auth: KEY }, { auth: KEY }]);
  });

  test("4: a 401 on the token request falls back to the key, with one warning", async () => {
    tokenAnswers = [401];
    const logger = new MemoryLogger(new FakeClock(0));
    const open = tracker(connection(true), home(), new FakeClock(1_000_000), logger);
    expect((await open.tracker.states()).ok).toBe(true);
    expect(graphql).toEqual([{ auth: KEY }]);
    const warnings = logger.lines.filter(
      (l) => l.kind === "message" && l.text.startsWith("tracker_auth"),
    );
    expect(warnings).toHaveLength(1);
    const text = JSON.stringify(logger.lines);
    expect(text).toContain("connection c");
    expect(text).toContain("401");
    for (const secret of [SECRET, KEY, "T1"]) expect(text).not.toContain(secret);
  });

  test("a failed token request is tried again on the next call", async () => {
    tokenAnswers = [401, "T1"];
    const open = tracker(connection(true), home());
    await open.tracker.states();
    await open.tracker.states();
    expect(graphql.map((g) => g.auth)).toEqual([KEY, "Bearer T1"]);
  });

  test("a failed renewal logs one warning and the call carries the key", async () => {
    refused = new Set(["T1"]);
    tokenAnswers = ["T1", 401];
    const logger = new MemoryLogger(new FakeClock(0));
    const open = tracker(connection(true), home(), new FakeClock(1_000_000), logger);
    expect((await open.tracker.states()).ok).toBe(true);
    expect(graphql.map((g) => g.auth)).toEqual(["Bearer T1", KEY]);
    const warnings = logger.lines.filter(
      (l) => l.kind === "message" && l.text.startsWith("tracker_auth"),
    );
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).toContain("401");
  });

  test("5: a refused token is renewed once; a second refusal falls back to the key", async () => {
    refused = new Set(["T1"]);
    const open = tracker(connection(true), home());
    expect((await open.tracker.states()).ok).toBe(true);
    expect(tokens).toHaveLength(2);
    expect(graphql.map((g) => g.auth)).toEqual(["Bearer T1", "Bearer T2"]);

    graphql = [];
    tokens = [];
    tokenAnswers = ["T1", "T2"];
    refused = new Set(["T1", "T2"]);
    const other = tracker(connection(true), home());
    expect((await other.tracker.states()).ok).toBe(true);
    expect(graphql.map((g) => g.auth)).toEqual(["Bearer T1", "Bearer T2", KEY]);
  });

  test("9: redact hides both tokens, the secret and the key", async () => {
    refused = new Set(["T1"]);
    const open = tracker(connection(true), home());
    await open.tracker.states();
    const text = `a T1 b T2 c ${SECRET} d ${KEY}`;
    expect(open.redact(text)).toBe("a [redacted] b [redacted] c [redacted] d [redacted]");
  });

  test("6: the TL and key-file opens find the app values in poll.env only", async () => {
    const h = home();
    const keyFile = join(h, "key.txt");
    writeFileSync(keyFile, "key-file-text\n");
    const config = configOf(connection(true), { linear: { key_file: keyFile } });
    const env = { DEVD_ROLE: "tl" };
    const viaTl = tlConnectionEnv(config, "p", env, h);
    expect(Object.keys(viaTl).sort()).toEqual(["DEVD_ROLE", "LINEAR_KEY"]);

    const factory = linearTrackerLogging(undefined, new FakeClock(1_000_000));
    for (const open of [
      openTlConnection(config, "p", env, h, factory),
      openKeyFileConnection(config, "p", h, factory),
    ]) {
      if (!open.ok) throw new Error(open.error.kind);
      await open.value.tracker.states();
    }
    expect(graphql.map((g) => g.auth).sort()).toEqual(["Bearer T1", "Bearer T1"]);
    expect(tokens.every((t) => t.client_secret === SECRET)).toBe(true);
    expect(JSON.stringify(tokens)).not.toContain("key-file-text");
  });

  test("7: on a worker, no app, the on-worker refusal and no token request", () => {
    const h = home();
    const config = configOf(connection(true), { hq: { host: "h", user: "u", key: "/k" } });
    const open = openTlConnection(config, "p", { DEVD_ROLE: "tl" }, h, linearTrackerLogging());
    expect(open.ok ? "ok" : open.error.kind).toBe("on-worker");
    expect(tokens).toHaveLength(0);
  });

  test("a cache written for another client id is not used", async () => {
    const h = home();
    mkdirSync(join(h, "linear-app-token"));
    writeFileSync(
      join(h, "linear-app-token", "c.json"),
      JSON.stringify({ token: "OLD", expires_at: 9e15, client_id: "someone-else" }),
    );
    await tracker(connection(true), h).tracker.states();
    expect(graphql).toEqual([{ auth: "Bearer T1" }]);
  });
});
