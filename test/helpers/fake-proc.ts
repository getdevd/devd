import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./tmp.ts";

/** One process of a fake `/proc`: its parent, process group, session and name. */
export type FakeProcess = {
  readonly ppid: number;
  readonly pgrp: number;
  readonly session: number;
  readonly name?: string;
  /** CPU time in clock ticks, written as `utime` and `stime` (fields 14 and 15). */
  readonly utime?: number;
  readonly stime?: number;
};

/**
 * A `/proc` directory a test controls: `stat` lines in the kernel format (state `S`), and
 * optional `io` files and `fd` links. No real process is read.
 */
export class FakeProc {
  readonly dir = tempDir("devd-proc-");

  set(pid: number, p: FakeProcess): void {
    const d = join(this.dir, String(pid));
    mkdirSync(d, { recursive: true });
    const name = p.name ?? "cmd";
    writeFileSync(
      join(d, "stat"),
      `${pid} (${name}) S ${p.ppid} ${p.pgrp} ${p.session} 0 -1 0 0 0 0 0 ${p.utime ?? 0} ${p.stime ?? 0}\n`,
    );
  }

  /** Writes the process's `io` file with this `rchar`. */
  io(pid: number, rchar: number): void {
    const d = join(this.dir, String(pid));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "io"), `rchar: ${rchar}\nwchar: 0\nsyscr: 1\n`);
  }

  /** Sets the process's open fds: each a link to `socket:[inode]`, or to a file for null. */
  fds(pid: number, inodes: readonly (number | null)[]): void {
    const d = join(this.dir, String(pid), "fd");
    rmSync(d, { recursive: true, force: true });
    mkdirSync(d, { recursive: true });
    inodes.forEach((inode, fd) => {
      symlinkSync(inode === null ? "/dev/null" : `socket:[${inode}]`, join(d, String(fd)));
    });
  }

  remove(pid: number): void {
    rmSync(join(this.dir, String(pid)), { recursive: true, force: true });
  }
}

/**
 * The tree of the command-cut tests: a runtime 100 with its binary 101 and a helper 102 in
 * its own session; one command 200 with a child 201 and a grandchild 202 that called
 * `setsid`; and an unrelated session 300 with its child 301.
 */
export function commandTree(proc: FakeProc): void {
  proc.set(100, { ppid: 1, pgrp: 100, session: 100, name: "node" });
  proc.set(101, { ppid: 100, pgrp: 100, session: 100, name: "codex" });
  proc.set(102, { ppid: 101, pgrp: 102, session: 100, name: "codex-helper" });
  proc.set(200, { ppid: 101, pgrp: 200, session: 200, name: "bash" });
  proc.set(201, { ppid: 200, pgrp: 201, session: 200, name: "make" });
  proc.set(202, { ppid: 201, pgrp: 202, session: 202, name: "python3" });
  proc.set(300, { ppid: 1, pgrp: 300, session: 300, name: "sshd" });
  proc.set(301, { ppid: 300, pgrp: 300, session: 300, name: "bash" });
}
