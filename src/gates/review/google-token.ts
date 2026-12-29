import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Clock } from "../../core/clock.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";

/** The access token of the host's Google application default login. */
export type AccessToken = (deps: {
  readonly clock: Clock;
  readonly logger: Logger;
}) => Promise<Result<string, string>>;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const TOKEN_TIMEOUT_MS = 30_000;
const OAUTH_URL = "https://oauth2.googleapis.com/token";

const UserLogin = z.object({
  type: z.literal("authorized_user"),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  refresh_token: z.string().min(1),
});
const TokenReply = z.object({ access_token: z.string().min(1) });

async function tokenFrom(
  fetcher: Fetch,
  url: string,
  init: RequestInit,
): Promise<Result<string, string>> {
  try {
    const res = await fetcher(url, { ...init, signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS) });
    if (!res.ok) return err(`the Google token call answered HTTP ${res.status}`);
    const parsed = TokenReply.safeParse(await res.json());
    return parsed.success
      ? ok(parsed.data.access_token)
      : err("the Google token reply had no token");
  } catch {
    return err("the Google token call failed");
  }
}

const METADATA_TIMEOUT_MS = 3_000;
const METADATA_PATH = "/computeMetadata/v1/instance/service-accounts/default/token";

/** The token of the VM's metadata-server service account. A hung server ends at the timeout. */
async function metadataToken(
  fetcher: Fetch,
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
): Promise<Result<string, string>> {
  const host = env.GCE_METADATA_HOST ?? "metadata.google.internal";
  const abort = new AbortController();
  let cancel: () => void = () => {};
  const timedOut = new Promise<"timeout">((resolve) => {
    cancel = clock.timer(METADATA_TIMEOUT_MS, () => {
      abort.abort();
      resolve("timeout");
    });
  });
  const call = (async (): Promise<Result<string, string>> => {
    try {
      const res = await fetcher(`http://${host}${METADATA_PATH}`, {
        headers: { "Metadata-Flavor": "Google" },
        signal: abort.signal,
      });
      if (!res.ok) return err(`the metadata server answered HTTP ${res.status}`);
      const parsed = TokenReply.safeParse(await res.json());
      return parsed.success
        ? ok(parsed.data.access_token)
        : err("the metadata server reply had no token");
    } catch {
      return err("the metadata server call failed");
    }
  })();
  try {
    const first = await Promise.race([call, timedOut]);
    return first === "timeout" ? err("the metadata server did not answer within 3 seconds") : first;
  } finally {
    cancel();
  }
}

async function loginToken(
  fetcher: Fetch,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Result<string, string>> {
  const file = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (file === undefined) return err("GOOGLE_APPLICATION_CREDENTIALS is not set");
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return err("the Google application default login file could not be read");
  }
  const login = UserLogin.safeParse(json);
  if (!login.success) return err("only an authorized_user application default login is supported");
  return tokenFrom(fetcher, OAUTH_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: login.data.client_id,
      client_secret: login.data.client_secret,
      refresh_token: login.data.refresh_token,
    }).toString(),
  });
}

/**
 * The Google token of a review, with no Google CLI and no key file. The user login file named by
 * GOOGLE_APPLICATION_CREDENTIALS (authorized_user) is tried first; on any failure the VM's
 * metadata-server service account gives the token. When both fail the error names both. A
 * failure names the step, never a value of the file or the reply.
 */
export const googleToken =
  (fetcher: Fetch, env: Readonly<Record<string, string | undefined>>): AccessToken =>
  async ({ clock, logger }) => {
    const login = await loginToken(fetcher, env);
    if (login.ok) {
      logger.log({ kind: "review_token", source: "user_login" });
      return login;
    }
    const meta = await metadataToken(fetcher, env, clock);
    if (meta.ok) {
      logger.log({ kind: "review_token", source: "metadata_server" });
      return meta;
    }
    return err(`no Google token: user login: ${login.error}; metadata server: ${meta.error}`);
  };
