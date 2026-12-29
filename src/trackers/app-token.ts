import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type Clock, systemClock } from "../core/clock.ts";
import type { Connection } from "../core/config.ts";
import { type KeyConfig, trackerKey } from "./key.ts";
import type { Credential, CredentialAnswer } from "./tracker.ts";

type EnvMap = Readonly<Record<string, string | undefined>>;

/** The OAuth scope devd asks for. */
const APP_SCOPE = "read,write,issues:create,comments:create";
/** A cached token is used while more than this much of its life remains. */
const RENEW_MARGIN_MS = 5 * 24 * 60 * 60 * 1000;

/** The two values of a Linear OAuth app. */
export type AppValues = { readonly clientId: string; readonly clientSecret: string };

/** Test seam: the token and GraphQL URLs. Only tests set it. */
let endpoints: { tokenUrl: string; graphqlUrl: string | undefined } = {
  tokenUrl: "https://api.linear.app/oauth/token",
  graphqlUrl: undefined,
};
export function setLinearEndpointsForTests(
  value: { tokenUrl: string; graphqlUrl?: string } | undefined,
): void {
  endpoints = {
    tokenUrl: value?.tokenUrl ?? "https://api.linear.app/oauth/token",
    graphqlUrl: value?.graphqlUrl,
  };
}
/**
 * The GraphQL URL override; undefined means the SDK default. A real run of the built binary sets
 * `DEVD_TEST_LINEAR_GRAPHQL_URL` to reach a stand-in tracker; it is inert when unset.
 */
export const graphqlUrlOverride = (): string | undefined =>
  endpoints.graphqlUrl ?? (process.env.DEVD_TEST_LINEAR_GRAPHQL_URL || undefined);

/**
 * The app values of a connection: the environment first, then `<home>/poll.env`. A missing or
 * empty value, a connection without `app`, or a worker all give null: never a refusal. It
 * never reads `linear.key_file`.
 */
export function appValues(
  config: KeyConfig,
  connection: Connection,
  env: EnvMap,
  home: string,
  readFile?: (path: string) => string,
): AppValues | null {
  if (connection.kind !== "linear" || connection.app === undefined) return null;
  if (config.hq !== undefined) return null;
  const read = (name: string): string | null => {
    const fromEnv = env[name];
    if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
    const polled = trackerKey(config, name, { kind: "poll-only", home }, readFile);
    return polled.ok ? polled.value.value : null;
  };
  const clientId = read(connection.app.client_id_env);
  const clientSecret = read(connection.app.client_secret_env);
  return clientId === null || clientSecret === null ? null : { clientId, clientSecret };
}

const TokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().optional(),
});

/** The token request failed; `status` is the HTTP status, or null when none came back. */
type TokenFailure = { readonly status: number | null };

/** Gets one access token by client credentials. No error text holds a value. */
async function fetchAppToken(
  values: AppValues,
  clock: Clock = systemClock,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; token: string; expiresAt: number } | { ok: false; failure: TokenFailure }> {
  try {
    const response = await fetchFn(endpoints.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: values.clientId,
        client_secret: values.clientSecret,
        scope: APP_SCOPE,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return { ok: false, failure: { status: response.status } };
    const body = TokenResponse.safeParse(await response.json());
    if (!body.success) return { ok: false, failure: { status: response.status } };
    return {
      ok: true,
      token: body.data.access_token,
      expiresAt: clock.now() + (body.data.expires_in ?? 0) * 1000,
    };
  } catch {
    return { ok: false, failure: { status: null } };
  }
}

const Cached = z.object({
  token: z.string().min(1),
  expires_at: z.number(),
  client_id: z.string(),
});
type Cached = z.infer<typeof Cached>;

const cachePath = (home: string, connection: string): string =>
  join(home, "linear-app-token", `${connection}.json`);

function readCache(path: string, clientId: string): Cached | null {
  try {
    const parsed = Cached.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success && parsed.data.client_id === clientId ? parsed.data : null;
  } catch {
    return null;
  }
}

const isFresh = (t: { expiresAt: number } | null, now: number): boolean =>
  t !== null && t.expiresAt - now > RENEW_MARGIN_MS;

function writeCache(path: string, value: Cached): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch {
    // The cache is best effort: the next call fetches again.
  }
}

/**
 * The credential holder of one connection. Without app values it only answers the API key.
 * With them it answers an access token, from the cache file while more than 5 days remain.
 * A failed token request falls back to the API key.
 */
export function createCredential(input: {
  readonly connection: string;
  readonly apiKey: string;
  readonly app: AppValues | null;
  readonly home: string;
  readonly fetchFn?: typeof fetch;
}): Credential {
  const { app, apiKey } = input;
  const used = new Set<string>();
  let token: { value: string; expiresAt: number } | null = null;
  const path = cachePath(input.home, input.connection);

  const keyAnswer: CredentialAnswer = { secret: apiKey, kind: "api-key" };

  const fetchNew = async (clock: Clock): Promise<CredentialAnswer | null> => {
    if (app === null) return null;
    const got = await fetchAppToken(app, clock, input.fetchFn);
    if (!got.ok) {
      return { ...keyAnswer, tokenFailure: got.failure };
    }
    token = { value: got.token, expiresAt: got.expiresAt };
    used.add(got.token);
    writeCache(path, { token: got.token, expires_at: got.expiresAt, client_id: app.clientId });
    return { secret: got.token, kind: "app" };
  };

  /** The token in memory or in the cache file while it is fresh; else null. */
  const freshToken = (now: number): { value: string; expiresAt: number } | null => {
    if (app === null) return null;
    if (!isFresh(token, now)) {
      const cached = readCache(path, app.clientId);
      const candidate =
        cached === null ? null : { value: cached.token, expiresAt: cached.expires_at };
      token = isFresh(candidate, now) ? candidate : null;
      if (token !== null) used.add(token.value);
    }
    return token;
  };
  const answerOf = (clock: Clock): CredentialAnswer | null => {
    if (app === null) return keyAnswer;
    const fresh = freshToken(clock.now());
    return fresh === null ? null : { secret: fresh.value, kind: "app" };
  };

  return {
    apiKey,
    ready: (clock = systemClock) => answerOf(clock),
    async current(clock = systemClock) {
      return answerOf(clock) ?? (await fetchNew(clock)) ?? keyAnswer;
    },
    async refresh(clock = systemClock) {
      if (app === null) return null;
      return fetchNew(clock);
    },
    secrets() {
      return [apiKey, ...(app === null ? [] : [app.clientSecret]), ...used].filter((s) => s !== "");
    },
  };
}
