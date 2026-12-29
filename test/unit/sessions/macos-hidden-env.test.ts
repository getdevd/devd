import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { createMacosRunner } from "../../../src/sessions/macos/runner.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REF: SessionRef = {
  sessionId: "abc",
  name: "eng:A-1",
  runtime: "claude",
  handle: "devd-abc",
};
const START = "Tue Nov 10 09:55:31 2026";
const reply = (stdout: string, exitCode = 0, stderr = ""): Result<RunOutput, RunError> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr,
    truncated: false,
    durationMs: 1,
  });

type World = {
  /** pid, ppid, comm of the process table. */
  table?: string;
  /** `ps -E` lines. */
  env?: string;
  /** Start time per pid; a function lets a start change after the read. */
  start?: (pid: number, call: number) => string;
  registry?: string;
  tableFails?: boolean;
};

function answer(w: World, req: RunRequest, reads: Map<number, number>) {
  const args = req.args ?? [];
  if (req.cmd === "tmux") return reply(args[2] === "display-message" ? "100\n" : "");
  if (args[0] === "-E") return reply(w.env ?? "");
  if (args[0] === "-A") return w.tableFails ? reply("", 1, "ps: broke") : reply(w.table ?? "");
  const pid = Number(args[args.indexOf("-p") + 1]);
  const call = (reads.get(pid) ?? 0) + 1;
  reads.set(pid, call);
  return reply(`${(w.start ?? (() => START))(pid, call)}\n`);
}

function setup(w: World) {
  const clock = new FakeClock(0);
  const lockDir = tempDir();
  if (w.registry !== undefined) writeFileSync(join(lockDir, "members-abc"), w.registry);
  const killed: number[] = [];
  /** Every kill-server and every signal, in order. */
  const events: string[] = [];
  const reads = new Map<number, number>();
  const runner = createMacosRunner({
    clock,
    logger: new MemoryLogger(clock),
    lockDir,
    model: "m",
    env: { HOME: "/Users/u" },
    exec: async (req: RunRequest) => {
      if (req.cmd === "tmux" && req.args?.[2] === "kill-server") events.push("kill-server");
      return answer(w, req, reads);
    },
    kill: (pid: number) => {
      killed.push(pid);
      events.push(`kill ${pid}`);
    },
  });
  return { runner, killed, events };
}

const TABLE = [
  "1 0 /sbin/launchd",
  "100 1 tmux",
  "101 100 /bin/sh",
  "102 101 /bin/sleep",
  "200 1 /bin/sleep",
].join("\n");

describe("hidden environment", () => {
  test("a child of the server and its grandchild are ended without the token", async () => {
    const s = setup({ table: TABLE });
    expect(await s.runner.stop(REF)).toEqual(ok("stopped"));
    expect(s.killed.sort()).toEqual([101, 102]);
    expect(s.events[0]).toBe("kill-server");
    expect(s.events.slice(1).sort()).toEqual(["kill 101", "kill 102"]);
  });

  test("a process outside the tree is ended only with the token or a registry entry", async () => {
    const s = setup({
      table: TABLE,
      env: [
        "200 /bin/sleep 5",
        "300 node DEVD_SESSION_ID=abc",
        "400 node DEVD_SESSION_ID=other",
      ].join("\n"),
      registry: `500 ${START}\n`,
    });
    expect(await s.runner.stop(REF)).toEqual(ok("stopped"));
    expect(s.killed.sort()).toEqual([101, 102, 300, 500]);
  });

  test("a descendant whose start time changed after the read is not ended", async () => {
    const s = setup({
      table: TABLE,
      start: (pid, call) => (pid === 102 && call > 1 ? "Wed Nov 11 10:00:00 2026" : START),
    });
    expect(await s.runner.stop(REF)).toEqual(ok("stopped"));
    expect(s.killed).toEqual([101]);
  });

  test("a tree pid that the token also names is ended only while its start time holds", async () => {
    const s = setup({
      table: TABLE,
      env: "102 /bin/sleep DEVD_SESSION_ID=abc",
      start: (pid, call) => (pid === 102 && call > 1 ? "Wed Nov 11 10:00:00 2026" : START),
    });
    expect(await s.runner.stop(REF)).toEqual(ok("stopped"));
    expect(s.killed).toEqual([101]);
  });

  test("a failed process table read is stop-failed and ends nothing", async () => {
    const s = setup({ table: TABLE, tableFails: true, env: "300 node DEVD_SESSION_ID=abc" });
    const res = await s.runner.stop(REF);
    expect(res.ok === false && res.error.kind).toBe("stop-failed");
    expect(s.killed).toEqual([]);
    expect(s.events).toEqual([]);
  });
});
