import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "../core/result.ts";
import type { SlotPorts } from "../core/slot-ports.ts";

/**
 * The per-machine slot ledger of the old queue system,
 * kept in the same files by the same rules, so both systems count their children
 * against one cap. A slot file `<dir>/slots/<name>.<pid>` holds the session name on line
 * 1 and a pid on line 2. A slot is stale when no default-socket tmux session has its
 * name and its pid is dead.
 */

const DEFAULT_CAP = 2;

export type SlotError =
  /** The machine is at its cap: `box full: <n>/<cap>: <sessions>`. */
  | { readonly kind: "full"; readonly detail: string }
  /** The cap is not a whole number of at least 1: `bad box cap: <value>`. */
  | { readonly kind: "bad-cap"; readonly detail: string }
  | { readonly kind: "lock"; readonly detail: string }
  | { readonly kind: "io"; readonly detail: string };

/** A slot this process holds. */
export type Slot = {
  /** The slot file's path. */
  readonly file: string;
  /**
   * Rewrites line 2 to `pid` under the ledger lock (temp file and rename), keeping
   * line 1. Called once the session's tmux server exists.
   */
  readonly setPid: (pid: number) => Promise<Result<void, SlotError>>;
  /** Removes the slot file. Safe to call twice. */
  readonly release: () => void;
};

export type SlotLedger = {
  /**
   * Takes a slot for `name`, held by `pid` (default: this process) until `setPid`. Counts
   * and publishes in one hold of the lock, so two takers never both see room.
   */
  readonly take: (
    name: string,
    pid?: number,
    own?: { readonly sessionId: string },
  ) => Promise<Result<Slot, SlotError>>;
  /** The live slot count and the cap, read without taking a slot. */
  readonly occupancy?: () => Promise<
    Result<{ readonly n: number; readonly cap: number }, SlotError>
  >;
  /** Removes the slot files of session `name`: for a session that has ended. */
  readonly releaseNamed: (name: string) => void;
  /** The pid of the tmux server of devd session `sessionId`, or null. */
  readonly serverPid: (sessionId: string) => Promise<number | null>;
};

export type SlotLedgerOptions = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly ports: SlotPorts;
  /**
   * The cap when neither `DEVD_BOX_MAX_CHILDREN` nor `max_children` is set. Default 2. A
   * function is read at each take, so a number that changes during a run is never stale.
   */
  readonly defaultCap?: number | (() => number | undefined) | undefined;
  /**
   * `engineer_slots` of the machine's config, which HQ writes. When set it is the cap and
   * `max_children` of the json file is not read; `DEVD_BOX_MAX_CHILDREN` still wins.
   */
  readonly hqSlots?: number | undefined;
  /** Test seam: runs inside the lock, after the count and before the slot is published. */
  readonly beforePublish?: (() => Promise<void>) | undefined;
};

/** The default cap of the options, read now. */
function defaultCapOf(opts: Pick<SlotLedgerOptions, "defaultCap">): number | undefined {
  return typeof opts.defaultCap === "function" ? opts.defaultCap() : opts.defaultCap;
}

/** `$DEVD_BOX_DIR`, else `~/.devd/box`. */
function boxDir(env: SlotLedgerOptions["env"]): string {
  const set = env.DEVD_BOX_DIR;
  return set !== undefined && set !== "" ? set : join(env.HOME ?? homedir(), ".devd", "box");
}

const BoxJson = z.looseObject({ max_children: z.unknown().optional() });

/** The json file's `max_children` as text; the default when the key is absent. */
function jsonCap(path: string, fallback: number): Result<string, SlotError> {
  let parsed: z.ZodSafeParseResult<z.infer<typeof BoxJson>>;
  try {
    parsed = BoxJson.safeParse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return badCap(`unreadable ${path}`);
  }
  if (!parsed.success) return badCap(`unreadable ${path}`);
  const value = parsed.data.max_children;
  return ok(value === undefined ? String(fallback) : String(value));
}

const badCap = (value: string) =>
  err<SlotError>({ kind: "bad-cap", detail: `bad box cap: ${value}` });

/**
 * The cap: `DEVD_BOX_MAX_CHILDREN` when set, else `engineer_slots` of the config (HQ's number), else `max_children` of the json file
 * (`DEVD_BOX_JSON`, else `~/.devd/box.json`), else the default cap (2 unless the ledger is given one). A value that is not digits, or is
 * below 1, and a json file that cannot be read are all `bad box cap`.
 */
function boxCap(
  env: SlotLedgerOptions["env"],
  fallback: number = DEFAULT_CAP,
  hqSlots?: number,
): Result<number, SlotError> {
  const jsonPath = env.DEVD_BOX_JSON ?? join(env.HOME ?? homedir(), ".devd", "box.json");
  let raw: Result<string, SlotError>;
  if (env.DEVD_BOX_MAX_CHILDREN !== undefined) raw = ok(env.DEVD_BOX_MAX_CHILDREN);
  else if (hqSlots !== undefined) raw = ok(String(hqSlots));
  else raw = existsSync(jsonPath) ? jsonCap(jsonPath, fallback) : ok(String(fallback));
  if (!raw.ok) return raw;
  if (!/^[0-9]+$/.test(raw.value)) return badCap(raw.value);
  const cap = Number(raw.value);
  return cap < 1 ? badCap(String(cap)) : ok(cap);
}

const lines = (file: string): [string, string] | null => {
  try {
    const text = readFileSync(file, "utf8").split("\n");
    return [text[0] ?? "", text[1] ?? ""];
  } catch {
    return null;
  }
};

/** The slot files in the directory: what the shell glob `slots/*` matches, in its order. */
function slotFiles(slots: string): string[] {
  try {
    return readdirSync(slots)
      .filter((f) => !f.startsWith("."))
      .sort()
      .map((f) => join(slots, f));
  } catch {
    return [];
  }
}

/** Writes the two-line file by temp file and rename, as the old script does. */
function writeSlot(file: string, name: string, pid: number): void {
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, `${name}\n${pid}\n`);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

const failed = (e: unknown): SlotError => ({
  kind: "io",
  detail: e instanceof Error ? e.message : String(e),
});

export function createSlotLedger(opts: SlotLedgerOptions): SlotLedger {
  const { ports } = opts;
  const dir = boxDir(opts.env);
  const slots = join(dir, "slots");

  /** Whether `pidText` is the tmux server of the session being taken. */
  async function isOwn(
    own: { readonly sessionId: string } | undefined,
    pidText: string,
  ): Promise<boolean> {
    if (own === undefined || !/^[0-9]+$/.test(pidText)) return false;
    return (await ports.serverPid(own.sessionId)) === Number(pidText);
  }

  /**
   * Counts the live slots and removes the stale ones. Runs inside the lock. A slot of the
   * same name whose pid is the tmux server of `own.sessionId` is that very session's
   * earlier take (a start repeated after it was cut off): it is replaced, not counted.
   * Any other slot counts, whatever its name.
   */
  async function count(
    name: string,
    own: { readonly sessionId: string } | undefined,
  ): Promise<{ n: number; sessions: string[] }> {
    let n = 0;
    const sessions: string[] = [];
    for (const file of slotFiles(slots)) {
      const read = lines(file);
      if (read === null) continue;
      const [session, pidText] = read;
      if (session === name && (await isOwn(own, pidText))) {
        rmSync(file, { force: true });
        continue;
      }
      const live =
        (session !== "" && (await ports.tmuxHasSession(session))) ||
        (pidText !== "" && /^[0-9]+$/.test(pidText) && ports.pidAlive(Number(pidText)));
      if (!live) {
        rmSync(file, { force: true });
        continue;
      }
      n += 1;
      sessions.push(session);
    }
    return { n, sessions };
  }

  async function take(
    name: string,
    pid: number = process.pid,
    own?: { readonly sessionId: string },
  ): Promise<Result<Slot, SlotError>> {
    const cap = boxCap(opts.env, defaultCapOf(opts), opts.hqSlots);
    if (!cap.ok) return cap;
    try {
      mkdirSync(slots, { recursive: true });
    } catch (e) {
      return err(failed(e));
    }
    const held = await ports.lock(dir);
    if (!held.ok) return err({ kind: "lock", detail: held.error });
    const unlock = held.value;
    const file = join(slots, `${name}.${process.pid}`);
    try {
      const { n, sessions } = await count(name, own);
      if (n >= cap.value)
        return err({ kind: "full", detail: `box full: ${n}/${cap.value}: ${sessions.join(",")}` });
      await opts.beforePublish?.();
      writeSlot(file, name, pid);
    } catch (e) {
      return err(failed(e));
    } finally {
      await unlock();
    }
    return ok({
      file,
      async setPid(newPid) {
        const again = await ports.lock(dir);
        if (!again.ok) return err({ kind: "lock", detail: again.error });
        try {
          writeSlot(file, name, newPid);
          return ok(undefined);
        } catch (e) {
          return err(failed(e));
        } finally {
          await again.value();
        }
      },
      release: () => rmSync(file, { force: true }),
    });
  }

  async function occupancy(): Promise<Result<{ n: number; cap: number }, SlotError>> {
    const cap = boxCap(opts.env, defaultCapOf(opts), opts.hqSlots);
    if (!cap.ok) return cap;
    const held = await ports.lock(dir);
    if (!held.ok) return err({ kind: "lock", detail: held.error });
    try {
      return ok({ n: (await count("", undefined)).n, cap: cap.value });
    } catch (e) {
      return err(failed(e));
    } finally {
      await held.value();
    }
  }

  return {
    take,
    occupancy,
    serverPid: (sessionId) => ports.serverPid(sessionId),
    releaseNamed(name) {
      for (const file of slotFiles(slots)) {
        if (lines(file)?.[0] === name) rmSync(file, { force: true });
      }
    },
  };
}
