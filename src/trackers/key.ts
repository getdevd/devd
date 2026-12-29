import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../core/config.ts";
import type { Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";

type EnvMap = Readonly<Record<string, string | undefined>>;

/**
 * The parts of the config the key reader needs. Any `hq` value marks a worker, so a raw
 * config that does not validate still names one.
 */
export type KeyConfig = { readonly hq?: unknown } & Pick<Config, "linear">;

/**
 * Where a tracker key is read from.
 * - `env`: the environment only.
 * - `env-or-poll`: for a TL, an EM, a Planner or a verifier, the poll env file, then the environment; else the environment.
 * - `key-file`: `linear.key_file` when the config has it, else the poll env file.
 * - `poll-only`: the poll env file, whatever the environment holds. The result also has the
 *   file's whole text, so a caller that rewrites the file keeps its other lines.
 */
export type KeySource =
  | { readonly kind: "env"; readonly env: EnvMap }
  | {
      readonly kind: "env-or-poll";
      readonly env: EnvMap;
      readonly home: string;
      /** The store vouches that the caller is a verifier session; the env never says so. */
      readonly verifier?: true;
    }
  | { readonly kind: "key-file"; readonly home: string }
  | { readonly kind: "poll-only"; readonly home: string };

/** A key that was looked for: its value (null when none was found) and, for `poll-only`, the file text. */
type KeyRead = {
  readonly value: string | null;
  /** Where the value came from. */
  readonly from: "env" | "poll" | "key-file" | null;
  readonly text?: string;
};

type KeyError =
  | { readonly kind: "on-worker" }
  | { readonly kind: "key-file"; readonly detail: string };

/** The text of the `on-worker` refusal. */
export const ON_WORKER = "workers have no tracker key; this goes through HQ";

export function describeKeyError(error: KeyError): string {
  return error.kind === "on-worker" ? ON_WORKER : error.detail;
}

/** The poll env file in the devd home: `NAME=value` lines for the api_key_env variables. */
export const pollEnvPath = (home: string): string => join(home, "poll.env");

/** A TL, an EM or a Planner finds its tracker key in the poll env file. */
export const readsPollEnvRole = (env: EnvMap): boolean =>
  env.DEVD_ROLE === "tl" || env.DEVD_ROLE === "em" || env.DEVD_ROLE === "planner";

let pollLogger: Logger | undefined;
/** The mtime of the poll env file at the last devd write or read, by path. */
const seenMtime = new Map<string, number>();

/** Sets where poll env writes and changes are logged (the real entry point calls it). */
export function setPollEnvLogger(logger: Logger | undefined): void {
  pollLogger = logger;
}

const mtimeOf = (path: string): number | null => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
};

/** Logs one devd write to the poll env file; the key value is never passed in. */
export function logPollEnvWrite(path: string, key: string, command: string, role: string): void {
  const m = mtimeOf(path);
  if (m !== null) seenMtime.set(path, m);
  try {
    pollLogger?.log({ kind: "poll_env", op: "write", key, command, role });
  } catch {
    // The record is best effort.
  }
}

/** Logs the new mtime when the file changed since devd last wrote or read it. */
function noteChange(path: string): void {
  const m = mtimeOf(path);
  if (m === null) return;
  const before = seenMtime.get(path);
  seenMtime.set(path, m);
  if (before === undefined || before === m) return;
  try {
    pollLogger?.log({ kind: "poll_env", op: "changed", mtime_ms: m });
  } catch {
    // The record is best effort.
  }
}

const readText = (path: string): string => readFileSync(path, "utf8");

/** The value of the last `NAME=value` line for `name`; null when there is none. */
function pollEnvValue(text: string, name: string): string | null {
  let found: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0 || line.slice(0, eq).trim() !== name) continue;
    let value = line.slice(eq + 1).trim();
    const q = value[0];
    if (value.length >= 2 && (q === '"' || q === "'") && value.endsWith(q)) {
      value = value.slice(1, -1);
    }
    found = value;
  }
  return found;
}

const present = (value: string | null | undefined): value is string =>
  value !== undefined && value !== null && value !== "";

function pollRead(home: string, name: string, readFile: (path: string) => string): KeyRead {
  let text = "";
  try {
    text = readFile(pollEnvPath(home));
    noteChange(pollEnvPath(home));
  } catch {
    // A missing or unreadable file holds no key.
  }
  const value = pollEnvValue(text, name);
  return { value: present(value) ? value : null, from: present(value) ? "poll" : null, text };
}

/**
 * The one reader of a tracker API key: no other devd code reads an `api_key_env` value
 * from the environment, reads the poll env file, or reads `linear.key_file`. A host whose
 * config names `hq` is a worker; workers hold no tracker key, so on a worker this returns
 * `on-worker` before it reads anything.
 */
export function trackerKey(
  config: KeyConfig,
  apiKeyEnv: string,
  from: KeySource,
  readFile: (path: string) => string = readText,
): Result<KeyRead, KeyError> {
  if (config.hq !== undefined) return err({ kind: "on-worker" });
  switch (from.kind) {
    case "env":
    case "env-or-poll": {
      const value = from.env[apiKeyEnv];
      const fromEnv: KeyRead = present(value)
        ? { value, from: "env" }
        : { value: null, from: null };
      const verifier = from.kind === "env-or-poll" && from.verifier === true;
      if (from.kind === "env" || !(verifier || readsPollEnvRole(from.env))) return ok(fromEnv);
      // The file wins: a long-lived session's environment can hold a stale copy.
      const { text: _, ...read } = pollRead(from.home, apiKeyEnv, readFile);
      return ok(read.value === null ? fromEnv : read);
    }
    case "poll-only":
      return ok(pollRead(from.home, apiKeyEnv, readFile));
    case "key-file":
      return keyFileRead(config, apiKeyEnv, from.home, readFile);
  }
}

/**
 * The key for a closeout. `linear.key_file` wins when the config has it; a file that cannot
 * be read or holds no key is one `key-file` error. A config without the setting falls back
 * to the `api_key_env` variable in the poll env file. With neither, one error names both
 * sources. No error text holds a key value.
 */
function keyFileRead(
  config: KeyConfig,
  apiKeyEnv: string,
  home: string,
  readFile: (path: string) => string,
): Result<KeyRead, KeyError> {
  const path = config.linear?.key_file;
  if (path !== undefined) {
    let text: string;
    try {
      text = readFile(path);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return err({ kind: "key-file", detail: `linear.key_file ${path}: cannot read it (${why})` });
    }
    const key = text.trim();
    return key === ""
      ? err({ kind: "key-file", detail: `linear.key_file ${path}: the file holds no key` })
      : ok({ value: key, from: "key-file" });
  }
  const { text: _, ...read } = pollRead(home, apiKeyEnv, readFile);
  return read.value === null
    ? err({
        kind: "key-file",
        detail: `the config has no linear.key_file, and ${pollEnvPath(home)} has no ${apiKeyEnv} line`,
      })
    : ok(read);
}
