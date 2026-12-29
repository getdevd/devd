import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { type ScanDeps, scanLiveSessions } from "../../../src/sessions/claude/live-scan.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "99999999-9999-4999-8999-999999999999";

const answer = (over: Partial<RunOutput>): RunOutput => ({
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  truncated: false,
  durationMs: 0,
  ...over,
});

/** A scan whose tmux socket directory holds one socket and whose tmux answers `tmux`. */
function scanWith(tmux: Partial<RunOutput>, procDir: string): ReturnType<typeof scanLiveSessions> {
  const base = tempDir();
  const sockets = join(base, `tmux-${process.getuid?.() ?? 0}`);
  mkdirSync(sockets);
  writeFileSync(join(sockets, "s"), "");
  const clock = new FakeClock(0);
  const deps: ScanDeps = {
    clock,
    logger: new MemoryLogger(clock),
    env: { TMUX_TMPDIR: base },
    exec: async () => ok(answer(tmux)),
    procDir,
  };
  return scanLiveSessions(deps);
}

const emptyProc = () => {
  const dir = join(tempDir(), "proc");
  mkdirSync(dir);
  return dir;
};

describe("the tmux part of the scan", () => {
  test("a session named devd-<id> on a socket is found", async () => {
    const res = await scanWith({ stdout: `devd-${ID}\nother\n` }, emptyProc());
    expect(res).toEqual(ok([{ sessionId: ID, name: null }]));
  });

  for (const stderr of [
    "no server running on /run/tmux-1000/s",
    "error connecting to /run/tmux-1000/s (No such file or directory)",
    "error connecting to /run/tmux-1000/s (Connection refused)",
  ]) {
    test(`a socket with no server is not a session: ${stderr}`, async () => {
      const res = await scanWith({ exitCode: 1, stderr }, emptyProc());
      expect(res).toEqual(ok([]));
    });
  }

  test("a socket tmux may not open fails the scan: its session could be live", async () => {
    const res = await scanWith(
      { exitCode: 1, stderr: "error connecting to /run/tmux-1000/s (Permission denied)" },
      emptyProc(),
    );
    expect(res.ok).toBe(false);
  });

  test("a timeout fails the scan", async () => {
    const res = await scanWith({ timedOut: true, exitCode: null }, emptyProc());
    expect(res.ok).toBe(false);
  });
});

describe("the process part of the scan", () => {
  /** A process directory with one entry whose `environ` is made by `make`. */
  function procWith(make: (entry: string) => void): string {
    const proc = emptyProc();
    const entry = join(proc, "4242");
    mkdirSync(entry);
    make(entry);
    return proc;
  }

  const environ = (...vars: string[]) => `${vars.join("\0")}\0`;

  test("a process that carries a session id is a session, named from its role and card", async () => {
    const proc = procWith((e) =>
      writeFileSync(
        join(e, "environ"),
        environ(`DEVD_SESSION_ID=${ID}`, "DEVD_ROLE=engineer", "DEVD_CARD=X-1"),
      ),
    );
    expect(await scanWith({ exitCode: 1, stderr: "no server running on s" }, proc)).toEqual(
      ok([{ sessionId: ID, name: "eng:X-1" }]),
    );
  });

  test("a process that has no session id is not a session", async () => {
    const proc = procWith((e) => writeFileSync(join(e, "environ"), environ("PATH=/bin")));
    expect(await scanWith({ stdout: "" }, proc)).toEqual(ok([]));
  });

  test("a process that ended during the scan has no environ and is skipped", async () => {
    expect(
      await scanWith(
        { stdout: "" },
        procWith(() => {}),
      ),
    ).toEqual(ok([]));
  });

  test("a process whose environment its own user is refused is skipped", async () => {
    const proc = procWith((e) => {
      writeFileSync(join(e, "environ"), environ(`DEVD_SESSION_ID=${ID}`));
      chmodSync(join(e, "environ"), 0o000);
    });
    // The kernel refuses a process like `(sd-pam)` the same way. A root user is refused nothing.
    const res = await scanWith({ stdout: "" }, proc);
    expect(res).toEqual(process.getuid?.() === 0 ? ok([{ sessionId: ID, name: null }]) : ok([]));
  });

  test("a readable devd session process still counts beside a refused one", async () => {
    const proc = emptyProc();
    const put = (pid: string, text: string, mode: number) => {
      mkdirSync(join(proc, pid));
      const file = join(proc, pid, "environ");
      writeFileSync(file, text);
      chmodSync(file, mode);
    };
    put("4242", environ("PATH=/bin"), 0o000);
    put("4243", environ(`DEVD_SESSION_ID=${ID}`), 0o644);
    expect(await scanWith({ stdout: "" }, proc)).toEqual(ok([{ sessionId: ID, name: null }]));
  });

  test("a process of this user whose environment cannot be read fails the scan", async () => {
    // `environ` is a directory: the read fails with EISDIR, which is neither an exit nor a refusal.
    const proc = procWith((e) => mkdirSync(join(e, "environ")));
    const res = await scanWith({ stdout: "" }, proc);
    expect(res.ok).toBe(false);
  });

  test("a process list that cannot be read fails the scan", async () => {
    const res = await scanWith({ stdout: "" }, join(tempDir(), "no-such-proc"));
    expect(res.ok).toBe(false);
  });
});
