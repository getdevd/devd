import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MEMORY_LOW_PERCENT } from "../core/config.ts";
import type { MessageKind } from "../core/message-kinds.ts";
import type { Store } from "../core/store.ts";

/** Percentage points above the threshold at which a low flag is cleared. */
const MEMORY_CLEAR_MARGIN = 10;
/** The days a snapshot file is kept. */
const KEEP_DAYS = 30;
const SNAPSHOT_ROWS = 20;
const MESSAGE_ROWS = 5;
const COMMAND_TIMEOUT_MS = 5000;
const COMMAND_MAX_BYTES = 64 * 1024;

/** The result of one snapshot command: its text, or why it failed. */
type CommandResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string };

type MemoryFs = {
  readonly readText: (path: string) => string;
  readonly mkdir: (path: string) => void;
  /** Creates the file exclusively with mode 0600; throws when it cannot. */
  readonly writeNew: (path: string, text: string) => void;
  readonly remove: (path: string) => void;
  readonly list: (dir: string) => string[];
  readonly mtimeMs: (path: string) => number;
};

const realMemoryFs: MemoryFs = {
  readText: (path) => readFileSync(path, "utf8"),
  mkdir: (path) => {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  },
  writeNew: (path, text) => writeFileSync(path, text, { flag: "wx", mode: 0o600 }),
  remove: (path) => rmSync(path, { force: true }),
  list: (dir) => readdirSync(dir),
  mtimeMs: (path) => statSync(path).mtimeMs,
};

export type MemoryCheckDeps = {
  readonly store: Store;
  /** The devd home; snapshots go to `<home>/memory`. */
  readonly home: string;
  /** Percent of `MemTotal`; default 10. */
  readonly lowPercent?: number;
  /** Runs one snapshot command with a timeout and an output cap. */
  readonly runCommand: (
    cmd: string,
    args: string[],
    limits: { readonly timeoutMs: number; readonly maxOutputBytes: number },
  ) => Promise<CommandResult>;
  readonly nowMs: () => number;
  readonly random: () => string;
  readonly warn: (line: string) => void;
  /** `/proc` file reads and snapshot file operations; default: the real ones. */
  readonly fs?: MemoryFs;
};

type Meminfo = { readonly total: number; readonly available: number };
type Oom = { readonly bootId: string; readonly count: number };
type Proc = { readonly pid: number; readonly rss: number; readonly name: string };
type Snapshot = {
  /** Null when the file could not be written. */
  readonly path: string | null;
  readonly top: readonly Proc[];
  /** The commands that failed. */
  readonly failed: readonly string[];
};

const kibOf = (text: string, key: string): number | null => {
  const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB\\s*$`, "m").exec(text);
  return m?.[1] === undefined ? null : Number(m[1]);
};

function parseMeminfo(text: string): Meminfo | null {
  const total = kibOf(text, "MemTotal");
  const available = kibOf(text, "MemAvailable");
  if (total === null || available === null || total <= 0 || available > total) return null;
  return { total, available };
}

function parseOomKill(text: string): number | null {
  const m = /^oom_kill\s+(\d+)\s*$/m.exec(text);
  return m?.[1] === undefined ? null : Number(m[1]);
}

/** The processes of `ps -eo pid,rss,comm` output, largest RSS first. */
function parsePs(text: string): Proc[] {
  const rows: Proc[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m?.[1] === undefined || m[2] === undefined || m[3] === undefined) continue;
    rows.push({ pid: Number(m[1]), rss: Number(m[2]), name: m[3] });
  }
  return rows.sort((a, b) => b.rss - a.rss || a.pid - b.pid);
}

/** One `<id> MemoryCurrent=<n>` line for each block of `systemctl show` output. */
function parseUnits(text: string): string[] {
  const lines: string[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const id = /^Id=(.*)$/m.exec(block)?.[1];
    if (id === undefined) continue;
    const mem = /^MemoryCurrent=(.*)$/m.exec(block)?.[1] ?? "unknown";
    lines.push(`${id} MemoryCurrent=${mem}`);
  }
  return lines;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Tells the owner, on HQ, when memory runs low or the kernel kills a process for lack of it.
 * Each report comes with a file that lists the processes that hold the most memory.
 *
 * The two signals are independent: a read that fails is a warning and skips only its signal.
 * The decision is made inside one immediate transaction on values read again there, so two
 * overlapping polls never report the same thing twice and never act on an older reading
 * than one another poll already acted on. The snapshot is taken before, outside the
 * transaction; a poll whose report is no longer due deletes its own file.
 */
export async function checkMemory(deps: MemoryCheckDeps): Promise<void> {
  const { store } = deps;
  const fs = deps.fs ?? realMemoryFs;
  const threshold = deps.lowPercent ?? DEFAULT_MEMORY_LOW_PERCENT;
  const warned = new Set<string>();
  const warnOnce = (signal: string, detail: string) => {
    if (warned.has(signal)) return;
    warned.add(signal);
    deps.warn(`memory check: ${signal} not checked: ${detail}`);
  };

  const readMem = (): Meminfo | null => {
    try {
      const mem = parseMeminfo(fs.readText("/proc/meminfo"));
      if (mem === null)
        warnOnce("low memory", "/proc/meminfo has no usable MemTotal and MemAvailable");
      return mem;
    } catch (e) {
      warnOnce("low memory", errorText(e));
      return null;
    }
  };
  const readOom = (): Oom | null => {
    try {
      const count = parseOomKill(fs.readText("/proc/vmstat"));
      const bootId = fs.readText("/proc/sys/kernel/random/boot_id").trim();
      if (count === null || bootId === "") {
        warnOnce("kernel OOM kills", "/proc/vmstat or the boot id has no usable value");
        return null;
      }
      return { bootId, count };
    } catch (e) {
      warnOnce("kernel OOM kills", errorText(e));
      return null;
    }
  };
  const percentOf = (m: Meminfo) => (m.available / m.total) * 100;
  const flaggedNow = () =>
    store.newestEventOfKind("memory.flag", "memory.clear")?.kind === "memory.flag";
  const storedOom = (): Oom | null => {
    const d = store.newestEventOfKind("memory.oom-count")?.data;
    return typeof d?.boot_id === "string" && typeof d.count === "number"
      ? { bootId: d.boot_id, count: d.count }
      : null;
  };
  const oomRise = (read: Oom | null, stored: Oom | null): number =>
    read !== null && stored !== null && stored.bootId === read.bootId && read.count > stored.count
      ? read.count - stored.count
      : 0;

  /** Acts on the fresh percentage; true when it used the snapshot in a message. */
  const decideLow = (pct: number, flagged: boolean, snap: Snapshot | null): boolean => {
    if (pct >= threshold + MEMORY_CLEAR_MARGIN && flagged) store.appendEvent("memory.clear", {});
    if (pct >= threshold || flagged || snap === null) return false;
    store.addMessageWithEvent(
      owner(
        "memory-low",
        `BLOCKED: devd HQ memory is low: ${pct.toFixed(1)}% is available, under ${threshold}%. ${describe(snap)}`,
      ),
      { kind: "memory.flag", data: { available_percent: Math.round(pct * 10) / 10 } },
    );
    return true;
  };
  const decideOom = (fresh: Oom, stored: Oom | null, snap: Snapshot | null): boolean => {
    const data = { boot_id: fresh.bootId, count: fresh.count };
    if (stored === null || stored.bootId !== fresh.bootId) {
      store.appendEvent("memory.oom-count", data);
      return false;
    }
    if (fresh.count <= stored.count || snap === null) return false;
    const kills = fresh.count - stored.count;
    store.addMessageWithEvent(
      owner(
        "memory-oom",
        `BLOCKED: the kernel recorded ${kills} out-of-memory kill${kills === 1 ? "" : "s"} on HQ since the last check. ${describe(snap)}`,
      ),
      { kind: "memory.oom", data: { kills, ...data } },
    );
    store.appendEvent("memory.oom-count", data);
    return true;
  };

  const mem = readMem();
  const oom = readOom();
  const lowDue = mem !== null && percentOf(mem) < threshold && !flaggedNow();
  const oomDue = oomRise(oom, storedOom()) > 0;

  let snapshot: Snapshot | null = null;
  if (lowDue || oomDue) snapshot = await takeSnapshot(deps, fs);
  let used = false;
  try {
    store.atomicallyNow(() => {
      const freshMem = mem === null ? null : readMem();
      const freshOom = oom === null ? null : readOom();
      if (freshMem !== null && decideLow(percentOf(freshMem), flaggedNow(), snapshot)) used = true;
      if (freshOom !== null && decideOom(freshOom, storedOom(), snapshot)) used = true;
    });
  } catch (e) {
    used = false;
    deps.warn(`memory check: the report was not stored: ${errorText(e)}`);
  }
  if (snapshot?.path != null && !used) {
    try {
      fs.remove(snapshot.path);
    } catch (e) {
      deps.warn(`memory check: the unused snapshot was not deleted: ${errorText(e)}`);
    }
  }
}

function owner(kind: MessageKind, text: string): Parameters<Store["addMessageWithEvent"]>[0] {
  return {
    kind,
    type: "message",
    from: "poll",
    to: "owner",
    text,
    class: "BLOCKED",
    owner_must_clear: true,
  };
}

/** What a message says of its snapshot: the file, the five largest processes, failed commands. */
function describe(s: Snapshot): string {
  const where = s.path === null ? "The snapshot could not be written." : `Snapshot: ${s.path}.`;
  const failed = s.failed.length === 0 ? "" : ` ${s.failed.join(" and ")} failed.`;
  const top = s.top
    .slice(0, MESSAGE_ROWS)
    .map((p) => `${p.pid} ${p.name} ${p.rss} KiB`)
    .join("; ");
  return `${where}${failed}${top === "" ? "" : ` Largest by RSS: ${top}.`}`;
}

async function takeSnapshot(deps: MemoryCheckDeps, fs: MemoryFs): Promise<Snapshot> {
  const limits = { timeoutMs: COMMAND_TIMEOUT_MS, maxOutputBytes: COMMAND_MAX_BYTES };
  const failed: string[] = [];
  const ps = await deps.runCommand("ps", ["-eo", "pid,rss,comm", "--sort=-rss"], limits);
  const units = await deps.runCommand(
    "systemctl",
    ["--user", "show", "devd-work.slice", "devd-*", "-p", "Id,MemoryCurrent"],
    limits,
  );
  const procs = ps.ok ? parsePs(ps.text) : [];
  const lines = ["# processes by RSS in KiB: pid rss name"];
  if (ps.ok) lines.push(...procs.slice(0, SNAPSHOT_ROWS).map((p) => `${p.pid} ${p.rss} ${p.name}`));
  else {
    failed.push("ps");
    lines.push(`ps failed: ${ps.error}`);
  }
  lines.push("# devd units: id MemoryCurrent");
  if (units.ok) lines.push(...parseUnits(units.text));
  else {
    failed.push("systemctl");
    lines.push(`systemctl failed: ${units.error}`);
  }
  const dir = join(deps.home, "memory");
  const stamp = new Date(deps.nowMs())
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replaceAll(":", "-");
  const path = join(dir, `${stamp}-${deps.random()}.txt`);
  let written: string | null = path;
  try {
    fs.mkdir(dir);
    prune(deps, fs, dir);
    fs.writeNew(path, `${lines.join("\n")}\n`);
  } catch (e) {
    deps.warn(`memory check: the snapshot was not written: ${errorText(e)}`);
    // An existing file is another poll's evidence: remove only a file this call may have made.
    if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) {
      try {
        fs.remove(path);
      } catch {
        // The file may not exist.
      }
    }
    written = null;
  }
  return { path: written, top: procs, failed };
}

/** Deletes snapshot files older than 30 days; an error is a warning. */
function prune(deps: MemoryCheckDeps, fs: MemoryFs, dir: string): void {
  try {
    const cutoff = deps.nowMs() - KEEP_DAYS * 86_400_000;
    for (const name of fs.list(dir)) {
      if (!name.endsWith(".txt")) continue;
      const path = join(dir, name);
      if (fs.mtimeMs(path) < cutoff) fs.remove(path);
    }
  } catch (e) {
    deps.warn(`memory check: old snapshots were not deleted: ${errorText(e)}`);
  }
}
