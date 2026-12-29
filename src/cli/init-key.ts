import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type Config, devdHome, type LinearConnection, loadConfig } from "../core/config.ts";
import { describeKeyError, logPollEnvWrite, pollEnvPath, trackerKey } from "../trackers/key.ts";
import type { CliDeps, InitKeyIo, InitLinearIo } from "./deps.ts";
import { asRecord, readRaw } from "./init-linear.ts";

/** The line init prints, once, when it needs a key or an answer and has no terminal. */
const TERMINAL_LINE = "run this in your own terminal: devd init";

const FIRST_KEY_ENV = "LINEAR_API_KEY";

/** `text` with the line for `name` replaced (or added at the end); other lines stay as they were. */
function withLine(text: string, name: string, key: string): string {
  const lines = text === "" ? [] : text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const mine = (raw: string): boolean => {
    const line = raw.trim();
    const eq = line.indexOf("=");
    return !line.startsWith("#") && eq >= 0 && line.slice(0, eq).trim() === name;
  };
  const line = `${name}=${key}`;
  const at = lines.findIndex(mine);
  const kept =
    at < 0 ? [...lines, line] : lines.flatMap((l, i) => (i === at ? [line] : mine(l) ? [] : [l]));
  return `${kept.join("\n")}\n`;
}

/** Writes the poll env file and logs the writer (the command and role) and the key name, never the value. */
export function writePollEnv(path: string, text: string, key: string, role: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, text, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
  logPollEnvWrite(path, key, "init", role);
}

function realKeyIo(deps: CliDeps): InitKeyIo {
  let reader: ReturnType<typeof createInterface> | null = null;
  let lines: AsyncIterator<string> | null = null;
  return {
    prompt: async (name) => {
      deps.out(`${name}: paste the Linear API key, then press enter\n`);
      reader ??= createInterface({ input: process.stdin });
      lines ??= reader[Symbol.asyncIterator]();
      const next = await lines.next();
      return next.done ? "" : next.value.trim();
    },
    close: () => reader?.close(),
    // Questions that a test hook answers read no stdin, so they need no terminal.
    isTTY: () => deps.initLinearIo !== undefined || process.stdin.isTTY === true,
    read: async (connection, key) => {
      const res = await deps.tracker("init", connection, key).states();
      return res.ok ? null : JSON.stringify(res.error);
    },
  };
}

/**
 * Makes sure the poll env file holds a working key for each connection of the config.
 * A line that passes one read is kept; otherwise the key is asked for, read once, and
 * written only when the read passes. With no terminal it asks nothing and ends with `terminal`.
 */
export async function ensureKeys(deps: CliDeps): Promise<boolean> {
  const io = keyIo(deps);
  try {
    return (await checkKeys(deps, io)) === "ok";
  } finally {
    io.close?.();
  }
}

/** The same check on an input the caller owns; says `terminal` when a key is needed and stdin is no terminal. */
export async function ensureKeysStep(deps: CliDeps, io: InitKeyIo): Promise<KeyStep> {
  return await checkKeys(deps, io);
}

/** The key input of `devd init`: the test hook, else stdin. */
export function keyIo(deps: CliDeps): InitKeyIo {
  return deps.initKeyIo ?? realKeyIo(deps);
}

/** How a key step ended: `terminal` means a key is needed and stdin is no terminal. */
export type KeyStep = "ok" | "failed" | "terminal";

const hasTerminal = (io: InitKeyIo): boolean => io.isTTY?.() ?? true;

/**
 * True for the first setup: no connection, no `hq` and no key in the poll env file.
 * An unreadable config is not a first setup.
 */
export function firstSetup(deps: CliDeps): boolean {
  const home = devdHome(deps.env);
  const raw = readRaw(join(home, "config.json"));
  if (raw === null || raw.hq !== undefined) return false;
  if (Object.keys(asRecord(raw.connections)).length > 0) return false;
  const read = trackerKey({}, FIRST_KEY_ENV, { kind: "poll-only", home });
  return read.ok && read.value.value === null;
}

/** The first setup with no terminal: prints the terminal line and says so. */
export function firstSetupNeedsTerminal(deps: CliDeps, io: InitKeyIo): boolean {
  if (hasTerminal(io) || !firstSetup(deps)) return false;
  deps.out(`${TERMINAL_LINE}\n`);
  return true;
}

/**
 * Asks once for the first Linear key (through the shared question reader; empty skips), checks it with one
 * read of the workspace and writes it to the poll env file. A failed read writes nothing.
 */
export async function firstKey(
  deps: CliDeps,
  linear: InitLinearIo,
): Promise<{ workspace: string | undefined } | false> {
  const home = devdHome(deps.env);
  const key = await linear.ask(`${FIRST_KEY_ENV}: paste the Linear API key, then press enter`);
  // An empty answer skips the Linear step, as it does at the other Linear questions.
  if (key === "") return { workspace: undefined };
  let workspace: string;
  try {
    workspace = await linear.api(key).workspace();
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    deps.err(`devd init: the key for ${FIRST_KEY_ENV} failed: ${why}\n`);
    return false;
  }
  const read = trackerKey({}, FIRST_KEY_ENV, { kind: "poll-only", home });
  const before = read.ok ? (read.value.text ?? "") : "";
  const path = pollEnvPath(home);
  const role = deps.env.DEVD_ROLE ?? "owner";
  writePollEnv(path, withLine(before, FIRST_KEY_ENV, key), FIRST_KEY_ENV, role);
  deps.out(`${FIRST_KEY_ENV}: key written to ${path}\n`);
  return { workspace };
}

/** The connections that hold a key; a file connection holds none. */
function linearConnections(config: Config): LinearConnection[] {
  return Object.values(config.connections ?? {}).flatMap((c) => (c.kind === "linear" ? [c] : []));
}

/** Asks for the key of `connection`, reads it once and writes it only when the read passes. */
async function askKey(
  deps: CliDeps,
  io: InitKeyIo,
  connection: LinearConnection,
  before: string,
): Promise<KeyStep> {
  const name = connection.api_key_env;
  if (!hasTerminal(io)) {
    deps.out(`${TERMINAL_LINE}\n`);
    return "terminal";
  }
  const key = await io.prompt(name);
  const failure = key === "" ? "no key given" : await io.read(connection, key);
  if (failure !== null) {
    deps.err(`devd init: the key for ${name} failed: ${failure}\n`);
    return "failed";
  }
  const path = pollEnvPath(devdHome(deps.env));
  writePollEnv(path, withLine(before, name, key), name, deps.env.DEVD_ROLE ?? "owner");
  deps.out(`${name}: key written to ${path}\n`);
  return "ok";
}

async function checkKeys(deps: CliDeps, io: InitKeyIo): Promise<KeyStep> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return "ok";
  const done = new Set<string>();
  for (const connection of linearConnections(config.value)) {
    const name = connection.api_key_env;
    if (done.has(name)) continue;
    done.add(name);
    const read = trackerKey(config.value, name, { kind: "poll-only", home });
    if (!read.ok) {
      // A worker holds no key: HQ keeps it, and init goes on without one.
      deps.out(`devd init: ${describeKeyError(read.error)}; the tracker key stays on HQ\n`);
      return "ok";
    }
    const before = read.value.text ?? "";
    const have = read.value.value;
    if (have !== null && (await io.read(connection, have)) === null) {
      deps.out(`${name}: key works\n`);
      continue;
    }
    const asked = await askKey(deps, io, connection, before);
    if (asked !== "ok") return asked;
  }
  return "ok";
}
