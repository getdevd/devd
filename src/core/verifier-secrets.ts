import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { devdHome } from "./config.ts";
import { err, ok, type Result } from "./result.ts";

/** Reads one Secret Manager secret by id. The error names a step, never a value. */
export type SecretReader = (secretId: string) => Promise<Result<string, string>>;

const READ_TIMEOUT_MS = 30_000;

/**
 * Reads a secret from Secret Manager with the machine's metadata-server token: the identity that
 * reads the staging secrets. The error names the step that failed and holds no value.
 */
export function metadataSecretReader(
  fetcher: typeof fetch,
  env: Readonly<Record<string, string | undefined>>,
  project: string,
): SecretReader {
  return async (secretId) => {
    const host = env.GCE_METADATA_HOST ?? "metadata.google.internal";
    try {
      const tokenRes = await fetcher(
        `http://${host}/computeMetadata/v1/instance/service-accounts/default/token`,
        { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(5_000) },
      );
      if (!tokenRes.ok) return err(`the metadata server answered HTTP ${tokenRes.status}`);
      const token = z.object({ access_token: z.string().min(1) }).safeParse(await tokenRes.json());
      if (!token.success) return err("the metadata server reply had no token");
      const res = await fetcher(
        `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretId}/versions/latest:access`,
        {
          headers: { authorization: `Bearer ${token.data.access_token}` },
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        },
      );
      if (!res.ok) return err(`Secret Manager answered HTTP ${res.status}`);
      const body = z
        .object({ payload: z.object({ data: z.string() }) })
        .safeParse(await res.json());
      if (!body.success) return err("the Secret Manager reply had no payload");
      const value = Buffer.from(body.data.payload.data, "base64").toString("utf8");
      return value === "" ? err("the secret is empty") : ok(value);
    } catch {
      return err("the call did not complete");
    }
  };
}

/** The marker that starts the refusal of a verifier start whose secret could not be read. */
const VERIFIER_SECRET_REFUSED = "verifier secret unreadable: ";

/** The name in a refusal made by `readVerifierSecrets`, or null for another text. */
export function unreadableSecretName(text: string): string | null {
  const at = text.indexOf(VERIFIER_SECRET_REFUSED);
  if (at < 0) return null;
  const name = /^[A-Z][A-Z0-9_]*/.exec(text.slice(at + VERIFIER_SECRET_REFUSED.length));
  return name === null ? null : name[0];
}

/**
 * Reads each named secret. The first one that fails stops the read; the error names the variable
 * and the step, never a value.
 */
export async function readVerifierSecrets(
  map: Readonly<Record<string, string>>,
  read: SecretReader,
): Promise<Result<Record<string, string>, string>> {
  const values: Record<string, string> = {};
  for (const [name, id] of Object.entries(map)) {
    const got = await read(id);
    if (!got.ok)
      return err(`${VERIFIER_SECRET_REFUSED}${name}: the Secret Manager read failed: ${got.error}`);
    values[name] = got.value;
  }
  return ok(values);
}

/** Replaces each secret value in `text` with its variable name. The longest value goes first. */
export function scrubSecrets(text: string, values: Readonly<Record<string, string>>): string {
  let out = text;
  for (const [name, value] of Object.entries(values).sort((a, b) => b[1].length - a[1].length)) {
    if (value !== "") out = out.split(value).join(name);
  }
  return out;
}

/** The most characters of a command output that devd stores. */
const OUTPUT_LIMIT = 8000;

/** Scrubs the secrets from an output and keeps its last `OUTPUT_LIMIT` characters, after a cut line. */
export function storedOutput(text: string, values: Readonly<Record<string, string>>): string {
  const clean = scrubSecrets(text, values);
  if (clean.length <= OUTPUT_LIMIT) return clean;
  const left = clean.length - OUTPUT_LIMIT;
  return `[output cut: first ${left} characters left out]\n${clean.slice(left)}`;
}

/** The variable that lists, by name only, the secret variables a verifier session holds. */
export const SECRET_NAMES_VARIABLE = "DEVD_VERIFIER_SECRET_NAMES";

/** The names a session was started with, from its environment. Never a value. */
function secretNamesOf(env: Readonly<Record<string, string | undefined>>): string[] {
  return (env[SECRET_NAMES_VARIABLE] ?? "").split(",").filter((n) => /^[A-Z][A-Z0-9_]*$/.test(n));
}

/** The secret values a session holds, by the names it was started with. */
export function secretsOfSession(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of secretNamesOf(env)) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

/** The exact values of the sessions this process started. They are never written to disk. */
const held = new Map<string, Record<string, string>>();

const namesFile = (env: Readonly<Record<string, string | undefined>>, sessionId: string) =>
  join(devdHome(env), "verifier-scrub", `${sessionId}.names`);

/**
 * Holds the exact values of a session in memory, for scrubbing its output. Only the names go to
 * disk, so a later capture knows that this session needs scrubbing.
 */
export function keepSessionSecrets(
  env: Readonly<Record<string, string | undefined>>,
  sessionId: string,
  values: Readonly<Record<string, string>>,
): void {
  held.set(sessionId, { ...values });
  mkdirSync(join(devdHome(env), "verifier-scrub"), { recursive: true, mode: 0o700 });
  writeFileSync(namesFile(env, sessionId), Object.keys(values).join(","), { mode: 0o600 });
}

/**
 * The values to scrub a session's output with: none when the session started with no secrets,
 * an error when it did and this process no longer holds the values. The values stay held, so a
 * second capture scrubs the same way.
 */
export function sessionSecretsToScrub(
  env: Readonly<Record<string, string | undefined>>,
  sessionId: string,
): Result<Record<string, string>, string> {
  if (!existsSync(namesFile(env, sessionId))) return ok({});
  const values = held.get(sessionId);
  return values === undefined ? err("the values of this session are not held here") : ok(values);
}
