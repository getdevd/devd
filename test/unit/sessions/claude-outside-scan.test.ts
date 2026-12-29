import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

type P = { pid: number; ppid: number; comm: string; cmd?: string };

/** A process table as a /proc directory, with a load file. */
function host(procs: P[], load = "0.10 0.20 0.30 1/200 999\n") {
  const dir = tempDir();
  const proc = join(dir, "proc");
  for (const p of procs) {
    mkdirSync(join(proc, String(p.pid)), { recursive: true });
    writeFileSync(join(proc, String(p.pid), "stat"), `${p.pid} (${p.comm}) S ${p.ppid} 0 0`);
    writeFileSync(join(proc, String(p.pid), "cmdline"), (p.cmd ?? p.comm).split(" ").join("\0"));
  }
  const loadavgPath = join(dir, "loadavg");
  writeFileSync(loadavgPath, load);
  return { procDir: proc, loadavgPath };
}

const seen: RunRequest[] = [];
let failing = false;

/** tmux answers with the server pid of each socket; nproc answers 4. */
const execOf =
  (servers: Record<string, number>, cores = "4\n", personal = "") =>
  async (req: RunRequest) => {
    const done = (stdout: string, exitCode = 0, stderr = "") => ran(exitCode, stdout, stderr);
    if (req.cmd === "nproc") return done(cores);
    if (req.args?.[0] === "list-sessions") {
      seen.push(req);
      if (failing) return done("", 1, "protocol version mismatch");
      return personal === "" ? done("", 1, "no server running on tmux/default") : done(personal);
    }
    const socket = req.args?.[1] ?? "";
    const pid = servers[socket];
    if (pid === undefined) return done("", 1, "no server running on tmux/x");
    return done(`${pid}\n`);
  };

async function scan(
  procs: P[],
  sessions: string[],
  opts: { cores?: string; load?: string; personal?: string } = {},
) {
  const mod = await import("../../../src/sessions/claude/outside-scan.ts").catch(() => null);
  expect(mod?.scanOutside).toBeDefined();
  if (mod === undefined || mod === null) throw new Error("unreachable");
  const clock = new FakeClock(0);
  return mod.scanOutside(
    {
      clock,
      logger: new MemoryLogger(clock),
      exec: execOf({ [`devd-${A}`]: 10, [`devd-${B}`]: 20 }, opts.cores, opts.personal),
      ...host(procs, opts.load),
    },
    sessions,
  );
}

const TABLE: P[] = [
  { pid: 1, ppid: 0, comm: "systemd" },
  { pid: 10, ppid: 1, comm: "tmux: server" },
  { pid: 11, ppid: 10, comm: "bash" },
  { pid: 12, ppid: 11, comm: "claude", cmd: "claude --resume a" },
  { pid: 20, ppid: 1, comm: "tmux: server" },
  { pid: 22, ppid: 20, comm: "claude", cmd: "claude --resume b" },
  { pid: 30, ppid: 1, comm: "codex", cmd: `codex ${"x".repeat(200)}` },
  { pid: 31, ppid: 1, comm: "node" },
];

describe("scanOutside", () => {
  test("lists agents of other tmux servers and orphans, not those of a running session", async () => {
    const res = await scan(TABLE, [A]);
    expect(res.ok && res.value.foreign.map((f) => f.pid)).toEqual([22, 30]);
    expect(res.ok && res.value.foreign[1]?.command.length).toBe(120);
    expect(res.ok && [res.value.load1, res.value.cores]).toEqual([0.1, 4]);
  });

  test("a tmux session on the default socket counts as outside work", async () => {
    const res = await scan([{ pid: 1, ppid: 0, comm: "systemd" }], [], {
      personal: "77 rel-0964\n",
    });
    expect(res.ok && res.value.foreign).toEqual([{ pid: 77, command: "tmux session rel-0964" }]);
  });

  test("the default-socket look ignores TMUX and a tmux error fails the scan", async () => {
    seen.length = 0;
    const clock = new FakeClock(0);
    const mod = await import("../../../src/sessions/claude/outside-scan.ts");
    const h = host([{ pid: 1, ppid: 0, comm: "systemd" }]);
    const d = {
      clock,
      logger: new MemoryLogger(clock),
      exec: execOf({}),
      env: { TMUX: "/x,1,0" },
      ...h,
    };
    await mod.scanOutside(d, []);
    expect(seen[0]?.env?.TMUX).toBe("");
    failing = true;
    const res = await mod.scanOutside(d, []);
    failing = false;
    expect(res.ok).toBe(false);
  });

  test("no tmux server on the default socket adds nothing", async () => {
    const res = await scan([{ pid: 1, ppid: 0, comm: "systemd" }], []);
    expect(res.ok && res.value.foreign).toEqual([]);
  });

  test("a session whose server is gone owns nothing", async () => {
    const res = await scan(TABLE, ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);
    expect(res.ok && res.value.foreign.map((f) => f.pid)).toEqual([12, 22, 30]);
  });

  test("an unreadable process table fails", async () => {
    const mod = await import("../../../src/sessions/claude/outside-scan.ts").catch(() => null);
    const clock = new FakeClock(0);
    const res = await mod?.scanOutside(
      {
        clock,
        logger: new MemoryLogger(clock),
        exec: execOf({}),
        procDir: join(tempDir(), "absent"),
        loadavgPath: join(tempDir(), "absent"),
      },
      [],
    );
    expect(res?.ok).toBe(false);
  });

  test("a command line that cannot be read fails", async () => {
    const h = host([{ pid: 40, ppid: 0, comm: "claude" }]);
    rmSync(join(h.procDir, "40", "cmdline"));
    mkdirSync(join(h.procDir, "40", "cmdline"));
    const mod = await import("../../../src/sessions/claude/outside-scan.ts").catch(() => null);
    expect(mod?.scanOutside).toBeDefined();
    const clock = new FakeClock(0);
    const res = await mod?.scanOutside(
      { clock, logger: new MemoryLogger(clock), exec: execOf({}), ...h },
      [],
    );
    expect(res?.ok).toBe(false);
  });

  /** A scan of TABLE whose reads of one process file throw `code`. */
  async function scanWithThrow(code: string, file: string, pid: number) {
    const mod = await import("../../../src/sessions/claude/outside-scan.ts").catch(() => null);
    expect(mod?.scanOutside).toBeDefined();
    const clock = new FakeClock(0);
    return mod?.scanOutside(
      {
        clock,
        logger: new MemoryLogger(clock),
        exec: execOf({ [`devd-${A}`]: 10, [`devd-${B}`]: 20 }),
        ...host(TABLE),
        readText: (path) => {
          if (path.endsWith(`/${pid}/${file}`)) {
            throw Object.assign(new Error(`${code}: read failed`), { code });
          }
          return readFileSync(path, "utf8");
        },
      },
      [A],
    );
  }

  test("a state read that gives ESRCH skips the process; EACCES still fails", async () => {
    const skipped = await scanWithThrow("ESRCH", "stat", 30);
    expect(skipped?.ok && skipped.value.foreign.map((f) => f.pid)).toEqual([22]);
    const denied = await scanWithThrow("EACCES", "stat", 30);
    expect(!denied?.ok && denied?.error).toContain("EACCES");
  });

  test("a command line read that gives ESRCH skips the process; EACCES still fails", async () => {
    const skipped = await scanWithThrow("ESRCH", "cmdline", 30);
    expect(skipped?.ok && skipped.value.foreign.map((f) => f.pid)).toEqual([22]);
    const denied = await scanWithThrow("EACCES", "cmdline", 30);
    expect(!denied?.ok && denied?.error).toContain("EACCES");
  });

  test("a parent chain that breaks fails", async () => {
    const res = await scan([{ pid: 40, ppid: 99, comm: "claude" }], []);
    expect(res.ok).toBe(false);
  });

  test.each([["abc"], ["-1 0 0"], ["nan 0 0"], [""]])("a load of %p fails", async (load) => {
    expect((await scan(TABLE, [A], { load })).ok).toBe(false);
  });

  test.each([["0\n"], ["x\n"], ["2.5\n"], [""]])("cores of %p fail", async (cores) => {
    expect((await scan(TABLE, [A], { cores })).ok).toBe(false);
  });
});
