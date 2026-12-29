/**
 * The egress checker. It joins three logs of one run as a dedicated test user and fails
 * on any connection that docs/network.json does not list. See run.sh for the setup.
 *
 *   resolver log  one JSON line per answer: {t, name, addr}      (t in ms)
 *   dropped DNS   one JSON line per dropped query: {t, dst, port}
 *   news          one JSON line per new connection the firewall logged: {t, dst, port}
 *   connects      one JSON line per connect: {t, exe, addr, port, pid, ppid}
 *   procs         one JSON line per sampled process: {t, pid, exe, cgroup, argv}
 *
 * Fail closed: a missing log file is an error, and a run with no connect fails. A new
 * connection that the firewall logged and no audit record matches (same address and port,
 * within 5 s) fails; one audit record satisfies one firewall record. A sampled process matches
 * a connect by pid and exe and by lifetime (started before it, not yet gone), so a reused pid
 * is not taken for the maker; when the sampler missed a short-lived maker, its parent is
 * looked up the same way.
 *
 * A connect is named only when the resolver logged its address within the 10 s before the
 * connect. Two or more different names for one address in that window is ambiguous and
 * fails: v1 does not guess. A connect with no name, a name that no row lists for that tool,
 * and a dropped DNS query each fail and are named.
 *
 * usage: bun check.ts --run <dir> --allowlist docs/network.json [--sets <file>] [--out <file>]
 *   <dir> holds resolver.jsonl dropped.jsonl connects.jsonl procs.jsonl
 *   --sets: JSON {"@machines": ["host", ...], "@deploy-origins": [...]}
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

/** How long before a connect the resolver must have logged its address. */
export const NAME_WINDOW_MS = 10_000;

const Resolved = z.object({ t: z.number(), name: z.string(), addr: z.string() });
const Dropped = z.object({ t: z.number(), dst: z.string(), port: z.number() });
const NewConn = Dropped.extend({
  src: z.string().optional(),
  sport: z.number().optional(),
  proto: z.string().optional(),
});
export const Connect = z.object({
  t: z.number(),
  exe: z.string(),
  addr: z.string(),
  port: z.number(),
  pid: z.number(),
  ppid: z.number().optional(),
});
const Proc = z.object({
  t: z.number(),
  pid: z.number(),
  ppid: z.number(),
  start: z.number(),
  /** When the sampler saw the process gone; absent while it lived on. Set by `readProcs`. */
  end: z.number().optional(),
  exe: z.string(),
  cgroup: z.string(),
  argv: z.array(z.string()).optional(),
});
const Exec = z.object({ t: z.number(), pid: z.number(), ppid: z.number(), exe: z.string() });
const Allowlist = z.object({
  rows: z.array(z.object({ tool: z.string(), host: z.string(), trigger: z.string() })),
});

export type Resolved = z.infer<typeof Resolved>;
export type Dropped = z.infer<typeof Dropped>;
type NewConn = z.infer<typeof NewConn>;
export type Exec = z.infer<typeof Exec>;
export type Connect = z.infer<typeof Connect>;
export type Proc = z.infer<typeof Proc>;
export type Allowlist = z.infer<typeof Allowlist>;
const SetsFile = z.record(z.string(), z.array(z.string()));
export type Sets = z.infer<typeof SetsFile>;

export type Failure = {
  kind: "unlisted" | "unnamed" | "ambiguous" | "dropped-dns" | "no-audit" | "udp" | "no-connects";
  /** The host (or hosts) the failure names; the address when no name exists. */
  hosts: string[];
  tool?: string;
  addr?: string;
  t: number;
};

export type Seen = {
  tool: string;
  host: string | null;
  addr: string;
  port: number;
  t: number;
  /** The systemd user unit of the maker, or null when no unit holds it. */
  unit: string | null;
  cgroup: string | null;
  /** Exes from the connecting process up to the sampled process of the unit; empty without one. */
  ancestry: string[];
  /** The exe of the unit's main process, the top of the chain. */
  main: string | null;
  /** The failure this very connection caused, if any. */
  fail: Failure | null;
};

export type Report = { ok: boolean; failures: Failure[]; seen: Seen[] };

const INTERPRETERS = new Set(["python", "python3", "bun", "node", "sh", "bash", "perl"]);
/** What `bun <word>` means: a bun command, not a script file, so the tool stays `bun`. */
const BUN_COMMANDS = new Set(["install", "i", "add", "remove", "update", "run", "x", "test", "pm"]);
const ALIASES: Record<string, string> = {
  "git-remote-https": "git",
  "git-remote-http": "git",
  bun: "devd",
};

const ProcEnd = z.object({ pid: z.number(), start: z.number(), end: z.number() });

/** The sampled processes of a run, each with its end time when the sampler saw it go. */
export function readProcs(file: string): Proc[] {
  const rows = readLines(file, z.union([Proc, ProcEnd]));
  const ends = new Map<string, number>();
  for (const r of rows) if (!("exe" in r)) ends.set(`${r.pid}:${r.start}`, r.end);
  const procs: Proc[] = [];
  for (const r of rows) {
    if (!("exe" in r)) continue;
    const end = ends.get(`${r.pid}:${r.start}`);
    procs.push(end === undefined ? r : { ...r, end });
  }
  return procs;
}

/** Loads JSON lines, each through `schema`. A missing file throws: the run fails closed. */
export function readLines<T>(file: string, schema: z.ZodType<T>): T[] {
  if (!existsSync(file)) throw new Error(`required log is missing: ${file}`);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => schema.parse(JSON.parse(l)));
}

/** The tool of a connect: the exe's name, or the script name when the exe is an interpreter. */
export function toolOf(exe: string, argv: string[] | undefined): string {
  const name = basename(exe);
  if (name === "bun" && argv?.some((a) => basename(a) === "devd" || a.endsWith("main.ts"))) {
    return "devd";
  }
  if (INTERPRETERS.has(name.replace(/[0-9.]+$/, "")) || INTERPRETERS.has(name)) {
    const script = argv?.slice(1).find((a) => !a.startsWith("-"));
    if (name === "bun" && script !== undefined && BUN_COMMANDS.has(script)) return "bun";
    if (script !== undefined) return ALIASES[basename(script)] ?? basename(script);
  }
  return ALIASES[name] ?? name;
}

/** The systemd user unit in a cgroup path: its last `.service` or `.scope` part. */
export function unitOf(cgroup: string): string | null {
  const parts = cgroup.split("/").filter((p) => /\.(service|scope)$/.test(p));
  const unit = parts.at(-1);
  if (unit === undefined || /^(session-\d+|user@\d+|init)\.(scope|service)$/.test(unit))
    return null;
  return unit;
}

/** True when the row's host pattern covers `host`. `sets` fills the `@` names. */
export function hostMatches(pattern: string, host: string, sets: Sets): boolean {
  if (pattern.startsWith("@")) return (sets[pattern] ?? []).some((p) => hostMatches(p, host, {}));
  if (pattern.startsWith("*."))
    return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return pattern === host;
}

function isLocal(addr: string): boolean {
  // IPv6 arrives expanded from the normaliser in audit.ts; the compressed forms are kept too.
  return (
    addr.startsWith("127.") ||
    addr === "::1" ||
    addr === "0:0:0:0:0:0:0:1" ||
    addr === "::" ||
    addr === "0:0:0:0:0:0:0:0" ||
    addr === "0.0.0.0"
  );
}

type Input = {
  resolved: Resolved[];
  dropped: Dropped[];
  news: NewConn[];
  /** Every exec of the test user, from audit: the process lineage at the time of the connect. */
  execs: Exec[];
  connects: Connect[];
  procs: Proc[];
  allowlist: Allowlist;
  sets?: Sets;
};

/**
 * The names the resolver gave `addr` in the window up to time `t`. Audit stamps a connect with
 * the kernel's coarse clock, which runs up to about 7 ms behind real time (measured), and the
 * resolver stamps a lookup with the same clock (a file mtime, see resolver.ts). A lookup
 * and a connect in the same clock tick therefore have equal stamps and their order is not
 * known: an equal stamp counts as a lookup before the connect (decided). Only a connect to the
 * very address of a lookup in the same tick passes that way, and the name is still judged
 * against the allowlist. A lookup stamped after the connect never names it.
 */
function namesFor(resolved: Resolved[], addr: string, t: number): string[] {
  const hits = resolved.filter((r) => r.addr === addr && r.t <= t && t - r.t <= NAME_WINDOW_MS);
  return [...new Set(hits.map((r) => r.name))];
}

/** How far apart a firewall record and its audit record may be. */
const NEW_WINDOW_MS = 5000;
/** Slack on a start time: it comes from clock ticks of 10 ms. An end needs none: the sampler logs it after the process is gone. */
const START_SLACK_MS = 20;

/**
 * The sampled process with this pid (and exe, when given) that was alive at `t`: it started
 * before the connect and had not ended. Of several, the latest start. A process the sampler
 * missed matches nothing, so a reused pid is never taken for another process.
 */
function findProc(procs: Proc[], pid: number, exe: string | null, t: number): Proc | undefined {
  const alive = procs.filter(
    (p) =>
      p.pid === pid &&
      (exe === null || p.exe === exe) &&
      p.start <= t + START_SLACK_MS &&
      (p.end === undefined || t <= p.end),
  );
  return alive.sort((a, b) => b.start - a.start)[0];
}

/**
 * The chain from `p` up to the unit's main process: follow the sampled parents while they run
 * in the same unit. The main process is the top of that chain, and only when its own parent is
 * the user's systemd manager: a process that merely has the right name, below something else,
 * is not the unit's main process. Null when the chain does not end there.
 */
function mainChain(procs: Proc[], p: Proc, t: number): Proc[] | null {
  const chain = [p];
  let top = p;
  for (let depth = 0; depth < 12; depth++) {
    const parent = findProc(procs, top.ppid, null, t);
    if (parent === undefined) return null;
    if (unitOf(parent.cgroup) === unitOf(p.cgroup)) {
      chain.push(parent);
      top = parent;
      continue;
    }
    return /\/systemd$/.test(parent.exe) ? chain : null;
  }
  return null;
}

/**
 * True when audit saw each link of the chain: the connecting process, and every process from
 * the sampled one up to the unit's main process, has an exec record before the connect whose
 * parent is the next link. A link the audit log lacks is not evidence, so the chain fails.
 */
function audited(execs: Exec[], c: Connect, chain: Proc[]): boolean {
  // Processes between the connect and `found` were walked by exec records, so they are
  // audited already; the connecting process, `found` and the chain above it need a record.
  const links: { pid: number; ppid: number }[] = [{ pid: c.pid, ppid: c.ppid ?? -1 }];
  for (const p of chain) links.push({ pid: p.pid, ppid: p.ppid });
  return links.every((l) => execs.some((e) => e.pid === l.pid && e.ppid === l.ppid && e.t <= c.t));
}

/** The maker of a connect, by audit evidence: the exes of its ancestors, up to the unit. */
type Lineage = { unit: string; cgroup: string; ancestry: string[]; main: string };

/**
 * Walks from the connect's parent up through the audited exec records until a sampled process
 * that runs in a systemd unit: that process is the unit's main process or one of its
 * children. Every step needs an exec record (or the sampled process itself), so the chain is
 * audit evidence, not a guess. A reused pid has a later exec record; the latest one before `t`
 * is taken. No ancestry up to a unit gives null, and a control with no lineage fails.
 */
function lineageOf(input: Input, c: Connect): Lineage | null {
  // The connecting process may itself belong to the unit (the unit's main process connects).
  const own = findProc(input.procs, c.pid, c.exe, c.t);
  if (own !== undefined && unitOf(own.cgroup) !== null) return unitLineage(input, c, own, []);
  const ancestry = [c.exe];
  let parent = c.ppid;
  for (let depth = 0; depth < 12 && parent !== undefined && parent > 1; depth++) {
    const found = findProc(input.procs, parent, null, c.t);
    if (found !== undefined && unitOf(found.cgroup) !== null) {
      return unitLineage(input, c, found, ancestry);
    }
    const exec = input.execs
      .filter((e) => e.pid === parent && e.t <= c.t)
      .sort((x, y) => y.t - x.t)[0];
    if (exec === undefined) return null;
    ancestry.push(exec.exe);
    parent = exec.ppid;
  }
  return null;
}

/** The lineage from a sampled unit process up to the unit's main process, all audited. */
function unitLineage(input: Input, c: Connect, found: Proc, ancestry: string[]): Lineage | null {
  const chain = mainChain(input.procs, found, c.t);
  if (chain === null || !audited(input.execs, c, chain)) return null;
  return {
    unit: unitOf(found.cgroup) ?? "",
    cgroup: found.cgroup,
    ancestry: [...ancestry, ...chain.map((q) => q.exe)],
    main: (chain.at(-1) ?? found).exe,
  };
}

/** Judges one connect: its record, and the failure it causes, if any. */
function judge(c: Connect, input: Input): { seen: Seen; fail: Failure | null } {
  const own = findProc(input.procs, c.pid, c.exe, c.t);
  const lineage = lineageOf(input, c);
  const tool = toolOf(c.exe, own?.argv);
  const cgroup = lineage?.cgroup ?? null;
  const unit = lineage?.unit ?? null;
  const ancestry = lineage?.ancestry ?? [];
  const main = lineage?.main ?? null;
  const base = { tool, addr: c.addr, port: c.port, t: c.t, unit, cgroup, ancestry, main };
  const names = namesFor(input.resolved, c.addr, c.t);
  const [host, ...others] = names;
  if (host === undefined) {
    const fail: Failure = { kind: "unnamed", hosts: [c.addr], tool, addr: c.addr, t: c.t };
    return { seen: { ...base, host: null, fail }, fail };
  }
  if (others.length > 0) {
    const fail: Failure = { kind: "ambiguous", hosts: names, tool, addr: c.addr, t: c.t };
    return { seen: { ...base, host: null, fail }, fail };
  }
  const listed = input.allowlist.rows.some(
    (r) => r.tool === tool && hostMatches(r.host, host, input.sets ?? {}),
  );
  const fail: Failure | null = listed
    ? null
    : { kind: "unlisted", hosts: [host], tool, addr: c.addr, t: c.t };
  return { seen: { ...base, host, fail }, fail };
}

/** The firewall records that no one-to-one assignment to an audit connect can cover. */
function unmatchedNews(news: NewConn[], connects: Connect[]): NewConn[] {
  const fits = (n: NewConn, c: Connect): boolean =>
    c.addr === n.dst && c.port === n.port && Math.abs(c.t - n.t) <= NEW_WINDOW_MS;
  const owner = new Map<number, number>(); // connect index -> firewall record index
  const assign = (ni: number, tried: Set<number>): boolean => {
    for (const [ci, c] of connects.entries()) {
      const n = news[ni];
      if (n === undefined || !fits(n, c) || tried.has(ci)) continue;
      tried.add(ci);
      const held = owner.get(ci);
      if (held === undefined || assign(held, tried)) {
        owner.set(ci, ni);
        return true;
      }
    }
    return false;
  };
  for (const ni of news.keys()) assign(ni, new Set());
  const covered = new Set(owner.values());
  return news.filter((_, ni) => !covered.has(ni));
}

/** Joins the logs and returns every failure. */
export function checkRun(input: Input): Report {
  const failures: Failure[] = input.dropped.map((d) => ({
    kind: "dropped-dns",
    hosts: [d.dst],
    addr: d.dst,
    t: d.t,
  }));
  const seen: Seen[] = [];
  const outside = input.connects.filter((c) => !isLocal(c.addr));
  if (outside.length === 0) failures.push({ kind: "no-connects", hosts: ["-"], t: 0 });
  // Only DNS to the resolver may use UDP, and the firewall accepts that before it logs. Any
  // logged UDP flow fails the run: the log has no per-socket id, so a reused source port
  // cannot be told from the first socket (D14).
  const tcpNews: NewConn[] = [];
  for (const n of input.news) {
    if (n.proto === "UDP") failures.push({ kind: "udp", hosts: [n.dst], addr: n.dst, t: n.t });
    else if (!isLocal(n.dst)) tcpNews.push(n);
  }
  // One audit event satisfies one firewall record. A maximum matching finds an eligible
  // assignment when one exists, whatever the order of the records.
  for (const n of unmatchedNews(tcpNews, outside)) {
    failures.push({ kind: "no-audit", hosts: [n.dst], addr: n.dst, t: n.t });
  }
  for (const c of outside) {
    const verdict = judge(c, input);
    seen.push(verdict.seen);
    if (verdict.fail !== null) failures.push(verdict.fail);
  }
  return { ok: failures.length === 0, failures, seen };
}

export type Control = {
  name: string;
  /** The host the run must fail with. */
  host: string;
  /** The kind of failure the control must produce, when it is not any failure naming the host. */
  kind?: Failure["kind"];
  /** Further names the failure must carry (the shared-address control names both names). */
  also?: string[];
  /** Pattern of the unit the maker must run in; absent for a control with no unit. */
  unit?: RegExp;
  /** Pattern of the exe of the unit's main process (tmux for a session, devd for poll). */
  main?: RegExp;
};

/**
 * A negative control passes (is healthy) only when the run fails, names its host, and, when
 * a unit is expected, a connect to that host was made under a matching unit. A control run
 * that passes means the check is broken.
 */
export function checkControl(report: Report, control: Control): { ok: boolean; why: string } {
  if (report.ok) return { ok: false, why: `${control.name}: the run passed; the check is broken` };
  // The failure is of the kind the control tests, and it comes from an audited connect: a
  // firewall record with no audit connect (no-audit) never proves an unnamed or ambiguous one.
  const fits = (f: Failure | null | undefined): boolean =>
    f?.hosts.includes(control.host) === true &&
    (control.kind === undefined || f.kind === control.kind) &&
    (control.also ?? []).every((n) => f.hosts.includes(n));
  if (!report.failures.some(fits)) {
    const what = control.kind === undefined ? "failure" : `failure of kind ${control.kind}`;
    return { ok: false, why: `${control.name}: there is no ${what} naming ${control.host}` };
  }
  if (control.kind !== undefined && !report.seen.some((s) => fits(s.fail))) {
    return {
      ok: false,
      why: `${control.name}: no audited connection gave the ${control.kind} failure for ${control.host}`,
    };
  }
  if (control.unit !== undefined) {
    // The very connection that caused the named failure must have exec ancestry to the unit.
    const maker = report.seen.find(
      (s) =>
        fits(s.fail) &&
        s.ancestry.length > 0 &&
        s.unit !== null &&
        control.unit?.test(s.unit) === true &&
        s.main !== null &&
        (control.main === undefined || control.main.test(s.main)),
    );
    if (maker === undefined) {
      return {
        ok: false,
        why: `${control.name}: the connection that names ${control.host} has no exec ancestry to a matching unit`,
      };
    }
  }
  return { ok: true, why: `${control.name}: failed as it must, naming ${control.host}` };
}

/** The unit patterns of the controls: sessions and the poll or listener units. */
export const SESSION_UNIT = /^devd-session-.+\.service$/;
export const SESSION_MAIN = /\/tmux$/;
export const POLL_MAIN = /\/(devd|bun)$/;
export const POLL_UNIT = /^devd-(poll|owner-listen)\.service$/;

function main(): number {
  const { values } = parseArgs({
    options: {
      run: { type: "string" },
      allowlist: { type: "string" },
      sets: { type: "string" },
      out: { type: "string" },
    },
  });
  if (values.run === undefined || values.allowlist === undefined) {
    process.stderr.write(
      "usage: check.ts --run <dir> --allowlist <network.json> [--sets f] [--out f]\n",
    );
    return 2;
  }
  const dir = values.run;
  const report = checkRun({
    resolved: readLines(join(dir, "resolver.jsonl"), Resolved),
    dropped: readLines(join(dir, "dropped.jsonl"), Dropped),
    news: readLines(join(dir, "news.jsonl"), NewConn),
    execs: readLines(join(dir, "execs.jsonl"), Exec),
    connects: readLines(join(dir, "connects.jsonl"), Connect),
    procs: readProcs(join(dir, "procs.jsonl")),
    allowlist: Allowlist.parse(JSON.parse(readFileSync(values.allowlist, "utf8"))),
    sets:
      values.sets === undefined
        ? {}
        : SetsFile.parse(JSON.parse(readFileSync(values.sets, "utf8"))),
  });
  if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const f of report.failures) {
    process.stdout.write(
      `FAIL ${f.kind}: ${f.hosts.join(",")} tool=${f.tool ?? "-"} addr=${f.addr ?? "-"} t=${f.t}\n`,
    );
  }
  process.stdout.write(report.ok ? "egress: PASS\n" : "egress: FAIL\n");
  return report.ok ? 0 : 1;
}

if (import.meta.main) process.exit(main());
