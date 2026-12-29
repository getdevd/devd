/**
 * Turns the raw logs of one egress run into the checker's JSON lines.
 *
 *   audit <audit.log>   ->  connects.jsonl   (SYSCALL + SOCKADDR records of connect)
 *   execs <audit.log>   ->  execs.jsonl      (execve calls: pid, ppid, exe, time)
 *   dropped <kernel log> -> dropped.jsonl    (nftables "devd-egress-dns-drop" lines)
 *   new <kernel log>     -> news.jsonl       (nftables "devd-egress-new" lines)
 *
 * usage: bun audit.ts audit|execs|dropped|new <file>   (prints JSON lines on stdout)
 */
import { readFileSync } from "node:fs";

export type Connect = {
  t: number;
  exe: string;
  addr: string;
  port: number;
  pid: number;
  ppid: number;
};

/** Decodes the hex `saddr` of a SOCKADDR record; null for a family other than IPv4 or IPv6. */
export function decodeSaddr(hex: string): { addr: string; port: number } | null {
  const b = Buffer.from(hex, "hex");
  if (b.length < 2) return null;
  const family = b.readUInt16LE(0);
  if (family === 2 && b.length >= 8) {
    return { port: b.readUInt16BE(2), addr: [...b.subarray(4, 8)].join(".") };
  }
  if (family === 10 && b.length >= 24) {
    const parts: string[] = [];
    for (let i = 8; i < 24; i += 2) parts.push(b.readUInt16BE(i).toString(16));
    const addr = parts.join(":");
    const mapped = /^0:0:0:0:0:ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(addr);
    if (mapped) {
      const hi = Number.parseInt(mapped[1] ?? "0", 16);
      const lo = Number.parseInt(mapped[2] ?? "0", 16);
      return { port: b.readUInt16BE(2), addr: `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}` };
    }
    return { port: b.readUInt16BE(2), addr };
  }
  return null;
}

type Event = { sys?: string; saddr?: string };

/** One connect from a SYSCALL line and its SOCKADDR hex; null when it is not an IP connect. */
function connectOf(id: string, sys: string, saddr: string): Connect | null {
  if (!/ syscall=42 /.test(sys)) return null;
  const dest = decodeSaddr(saddr);
  if (dest === null) return null;
  const num = (k: string) => Number(new RegExp(` ${k}=(\\d+)`).exec(sys)?.[1] ?? 0);
  return {
    t: Math.round(Number(id.split(":")[0]) * 1000),
    exe: /exe="([^"]*)"/.exec(sys)?.[1] ?? "",
    addr: normAddr(dest.addr),
    port: dest.port,
    pid: num("pid"),
    ppid: num("ppid"),
  };
}

/** The connects of a raw audit log: events with a connect SYSCALL and a SOCKADDR record. */
export function parseAudit(text: string): Connect[] {
  const events = new Map<string, Event>();
  for (const line of text.split("\n")) {
    const id = /msg=audit\((\d+\.\d+:\d+)\)/.exec(line)?.[1];
    if (id === undefined) continue;
    const e = events.get(id) ?? {};
    if (line.startsWith("type=SYSCALL")) e.sys = line;
    if (line.startsWith("type=SOCKADDR")) e.saddr = /saddr=([0-9A-Fa-f]+)/.exec(line)?.[1] ?? "";
    events.set(id, e);
  }
  const out: Connect[] = [];
  for (const [id, e] of events) {
    const c = e.sys === undefined || e.saddr === undefined ? null : connectOf(id, e.sys, e.saddr);
    if (c !== null) out.push(c);
  }
  return out;
}

/**
 * One spelling for an address: IPv4 as is, IPv6 as eight lowercase groups without leading
 * zeros, and an IPv4-mapped IPv6 address as its IPv4 form. The kernel log compresses IPv6
 * addresses with `::`; the audit decoder does not. Both must compare equal.
 */
export function normAddr(addr: string): string {
  if (!addr.includes(":")) return addr;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  let text = addr;
  if (dotted?.[1] !== undefined && dotted[2] !== undefined) {
    const o = dotted[2].split(".").map(Number);
    const hi = ((o[0] ?? 0) << 8) | (o[1] ?? 0);
    const lo = ((o[2] ?? 0) << 8) | (o[3] ?? 0);
    text = `${dotted[1]}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const [head = "", tail, ...extra] = text.split("::");
  if (extra.length > 0) return addr;
  const groups = (x: string) => (x === "" ? [] : x.split(":"));
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const fill =
    tail === undefined ? [] : Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0");
  const all = [...left, ...fill, ...right].map((g) => Number.parseInt(g, 16).toString(16));
  if (all.length !== 8 || all.some((g) => g === "NaN")) return addr;
  const mapped = /^0:0:0:0:0:ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(all.join(":"));
  if (mapped) {
    const hi = Number.parseInt(mapped[1] ?? "0", 16);
    const lo = Number.parseInt(mapped[2] ?? "0", 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return all.join(":");
}

export type KernelRow = {
  t: number;
  dst: string;
  port: number;
  src?: string;
  sport?: number;
  proto?: string;
};

/** The kernel-log lines with this nftables log prefix: time, destination address and port. */
function parseKernel(text: string, prefix: string): KernelRow[] {
  const out: KernelRow[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes(prefix)) continue;
    const dst = /DST=(\S+)/.exec(line)?.[1];
    const port = /DPT=(\d+)/.exec(line)?.[1];
    const t = /^(\d+\.\d+)/.exec(line)?.[1];
    if (dst === undefined || port === undefined || t === undefined) continue;
    const srcRaw = /SRC=(\S+)/.exec(line)?.[1];
    const src = srcRaw === undefined ? undefined : normAddr(srcRaw);
    const sport = /SPT=(\d+)/.exec(line)?.[1];
    const proto = /PROTO=(\S+)/.exec(line)?.[1];
    out.push({
      t: Math.round(Number(t) * 1000),
      dst: normAddr(dst),
      port: Number(port),
      ...(src === undefined || sport === undefined ? {} : { src, sport: Number(sport) }),
      ...(proto === undefined ? {} : { proto }),
    });
  }
  return out;
}

export type Exec = { t: number; pid: number; ppid: number; exe: string };

/**
 * The process creation records of a raw audit log: who started which program, and when.
 * An exec record is the process itself. A clone, clone3, fork or vfork record is the new
 * child (its pid is the call's return value) and the caller (its parent), so short-lived
 * processes are in the chain without a later look at /proc.
 */
export function parseExecs(text: string): Exec[] {
  const out: Exec[] = [];
  for (const line of text.split("\n")) {
    const row = execRow(line);
    if (row !== null) out.push(row);
  }
  return out;
}

/** One process creation record, or null when the line is not one or the call failed. */
function execRow(line: string): Exec | null {
  if (!line.startsWith("type=SYSCALL") || !/ syscall=(59|322|56|57|58|435) /.test(line))
    return null;
  if (!/ success=yes /.test(line)) return null;
  const id = /msg=audit\((\d+\.\d+):\d+\)/.exec(line)?.[1];
  if (id === undefined) return null;
  const num = (k: string) => Number(new RegExp(` ${k}=(\\d+)`).exec(line)?.[1] ?? 0);
  const t = Math.round(Number(id) * 1000);
  const exe = /exe="([^"]*)"/.exec(line)?.[1] ?? "";
  if (/ syscall=(59|322) /.test(line)) return { t, pid: num("pid"), ppid: num("ppid"), exe };
  const child = num("exit");
  return child === 0 ? null : { t, pid: child, ppid: num("pid"), exe };
}

/** The dropped DNS queries of a kernel log, from the nftables log prefix. */
export function parseDropped(text: string): KernelRow[] {
  return parseKernel(text, "devd-egress-dns-drop");
}

/** The new outbound connections the firewall logged, to join against the audit records. */
export function parseNew(text: string): KernelRow[] {
  return parseKernel(text, "devd-egress-new");
}

if (import.meta.main) {
  const [mode, file] = process.argv.slice(2);
  if (
    (mode !== "audit" && mode !== "dropped" && mode !== "new" && mode !== "execs") ||
    file === undefined
  ) {
    process.stderr.write("usage: audit.ts audit|execs|dropped|new <file>\n");
    process.exit(2);
  }
  const text = readFileSync(file, "utf8");
  const rows =
    mode === "audit"
      ? parseAudit(text)
      : mode === "execs"
        ? parseExecs(text)
        : mode === "dropped"
          ? parseDropped(text)
          : parseNew(text);
  for (const r of rows) process.stdout.write(`${JSON.stringify(r)}\n`);
}
