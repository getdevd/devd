import { lstatSync, readFileSync } from "node:fs";
import type { Clock } from "../core/clock.ts";
import { run } from "../core/run.ts";

/** What the memory guard check reads from the machine. Tests pass fakes. */
export type MemoryGuardIo = {
  /** Reads a text file; throws when it cannot. */
  readonly readText: (path: string) => string;
  /** Whether the path exists, without following a symlink (a broken link counts). */
  readonly exists: (path: string) => boolean;
  readonly hasCommand: (name: string) => boolean;
  /** Runs one command; `code` is null when it did not start. */
  readonly run: (
    argv: readonly string[],
  ) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  readonly pageSize: number;
};

export type MemoryGuard =
  | { readonly state: "ok" }
  | { readonly state: "fail"; readonly fixes: readonly { part: string; fix: string }[] }
  | { readonly state: "could not check"; readonly error: string };

const WORK_SLICE_FIX = "systemctl --user set-property --runtime devd-work.slice MemoryMax=60%";

const SWAPFILE = "/swapfile";
const SWAP_CREATE_FIX =
  `sudo sh -c 'set -eC; umask 077; : > /swapfile; dd if=/dev/zero of=/swapfile bs=1M count=8192 conv=notrunc status=none; mkswap /swapfile; swapon /swapfile; ` +
  `grep -qsE "^[[:space:]]*/swapfile[[:space:]]" /etc/fstab || echo "/swapfile none swap sw 0 0" >> /etc/fstab'`;
const SWAP_EXISTS_FIX =
  "swap is off and /swapfile exists; check it, then run: sudo swapon /swapfile";
const EARLYOOM_APT_FIX = "sudo apt-get install -y earlyoom && sudo systemctl enable --now earlyoom";
const EARLYOOM_OTHER_FIX =
  "install earlyoom with the system package manager and enable its service";
const UNIT_STATES = ["active", "inactive", "failed", "activating", "deactivating", "unknown"];

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The real reads of this machine; `which` is the CLI's own lookup. */
export function realMemoryGuardIo(deps: {
  readonly clock: Clock;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly which: (command: string, path: string) => string | null;
  readonly exec?: typeof run | undefined;
}): MemoryGuardIo {
  const exec = deps.exec ?? run;
  return {
    readText: (path) => readFileSync(path, "utf8"),
    exists: (path) => {
      try {
        lstatSync(path);
        return true;
      } catch (e) {
        if (e instanceof Error && "code" in e && e.code === "ENOENT") return false;
        throw e;
      }
    },
    hasCommand: (name) => deps.which(name, deps.env.PATH ?? "") !== null,
    run: async (argv) => {
      const [cmd = "", ...args] = argv;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
      const res = await exec(
        { cmd, args, purpose: "memory guard check", timeoutMs: 15_000, env },
        { clock: deps.clock, logger: { log: () => {} } },
      );
      return res.ok && !res.value.timedOut
        ? { code: res.value.exitCode, stdout: res.value.stdout, stderr: res.value.stderr }
        : { code: null, stdout: "", stderr: "" };
    },
    pageSize: 4096,
  };
}

type Part = { readonly fix: string | null; readonly error: string | null };
const OK: Part = { fix: null, error: null };

/** The fix for a machine with no swap, or `OK`; an unreadable `/proc/swaps` is an error. */
function swapPart(io: MemoryGuardIo): Part {
  let text: string;
  try {
    text = io.readText("/proc/swaps");
  } catch (e) {
    return { fix: null, error: `/proc/swaps: ${errorText(e)}` };
  }
  const rows = text.split("\n").filter((l) => l.trim() !== "");
  if (rows.length > 1) return OK;
  try {
    return { fix: io.exists(SWAPFILE) ? SWAP_EXISTS_FIX : SWAP_CREATE_FIX, error: null };
  } catch (e) {
    return { fix: null, error: `${SWAPFILE}: ${errorText(e)}` };
  }
}

async function earlyoomPart(io: MemoryGuardIo): Promise<Part> {
  const res = await io.run(["systemctl", "is-active", "earlyoom"]);
  if (res.code === null) return { fix: null, error: "systemctl did not start" };
  const state = res.stdout.trim();
  if (!UNIT_STATES.includes(state))
    return {
      fix: null,
      error: `systemctl is-active earlyoom: ${res.stderr.trim() || state || `exit ${res.code}`}`,
    };
  if (state === "active") return OK;
  return { fix: io.hasCommand("apt-get") ? EARLYOOM_APT_FIX : EARLYOOM_OTHER_FIX, error: null };
}

/** The value of one `systemctl --user show` property, or the reason it could not be read. */
async function showProperty(
  io: MemoryGuardIo,
  property: string,
): Promise<{ value: string } | { error: string }> {
  const res = await io.run(["systemctl", "--user", "show", "devd-work.slice", "-p", property]);
  if (res.code !== 0)
    return { error: `systemctl show ${property}: ${res.stderr.trim() || "did not run"}` };
  const line = res.stdout.split("\n").find((l) => l.startsWith(`${property}=`));
  return line === undefined
    ? { error: `no ${property} in the output` }
    : { value: line.slice(property.length + 1).trim() };
}

/** Whether the cap of `devd-work.slice` is 60% of memory, as the kernel enforces it. */
async function slicePart(io: MemoryGuardIo): Promise<Part> {
  let total: number;
  try {
    const kib = /^MemTotal:\s+(\d+)\s*kB/m.exec(io.readText("/proc/meminfo"))?.[1];
    if (kib === undefined) return { fix: null, error: "/proc/meminfo has no MemTotal" };
    total = Number(kib) * 1024;
  } catch (e) {
    return { fix: null, error: `/proc/meminfo: ${errorText(e)}` };
  }
  const page = io.pageSize;
  const expected = Math.floor((total * 0.6) / page) * page;
  const matches = (v: string) => /^\d+$/.test(v) && Math.abs(Number(v) - expected) <= page;
  const fail: Part = { fix: WORK_SLICE_FIX, error: null };
  const group = await showProperty(io, "ControlGroup");
  if ("error" in group) return { fix: null, error: group.error };
  if (group.value === "") {
    const max = await showProperty(io, "MemoryMax");
    if ("error" in max) return { fix: null, error: max.error };
    return matches(max.value) ? { fix: null, error: "devd-work.slice is not active" } : fail;
  }
  try {
    return matches(io.readText(`/sys/fs/cgroup${group.value}/memory.max`).trim()) ? OK : fail;
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return fail;
    return { fix: null, error: `memory.max: ${errorText(e)}` };
  }
}

/**
 * Whether this Linux HQ has swap and earlyoom, and (with `withSlice`) the cap on the work
 * slice. A state that cannot be read gives `could not check` with the error and no fix.
 */
export async function memoryGuard(io: MemoryGuardIo, withSlice: boolean): Promise<MemoryGuard> {
  const parts: [string, Part][] = [
    ["swap", swapPart(io)],
    ["earlyoom", await earlyoomPart(io)],
  ];
  if (withSlice) parts.push(["slice cap", await slicePart(io)]);
  const errors = parts.flatMap(([part, p]) => (p.error === null ? [] : [`${part}: ${p.error}`]));
  if (errors.length > 0) return { state: "could not check", error: errors.join("; ") };
  const fixes = parts.flatMap(([part, p]) => (p.fix === null ? [] : [{ part, fix: p.fix }]));
  return fixes.length === 0 ? { state: "ok" } : { state: "fail", fixes };
}
