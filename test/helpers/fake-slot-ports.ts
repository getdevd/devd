import { err, ok, type Result } from "../../src/core/result.ts";
import type { SlotPorts, Unlock } from "../../src/core/slot-ports.ts";

/**
 * Slot ports with no host: an in-process lock (one holder per directory), and sets for
 * the tmux sessions on the default socket and the live pids.
 */
export class FakeSlotPorts implements SlotPorts {
  readonly tmux = new Set<string>();
  readonly alive = new Set<number>();
  readonly servers = new Map<string, number>();
  /** When true, a session without a server pid has no tmux server. */
  noServer = false;
  #next = 4_000_000;
  readonly #held = new Map<string, Promise<void>>();

  /**
   * Waits for the directory's lock. With a `signal`, a waiter that is still waiting when it
   * aborts is removed and gets an error; a waiter that has the lock keeps it until it unlocks.
   */
  lock = async (dir: string, signal?: AbortSignal): Promise<Result<Unlock, string>> => {
    for (;;) {
      const current = this.#held.get(dir);
      if (current === undefined) break;
      if (signal === undefined) {
        await current;
        continue;
      }
      if (signal.aborted) return err("the wait for the lock was cancelled");
      let onAbort: () => void = () => {};
      const aborted = new Promise<void>((resolve) => {
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      });
      await Promise.race([current, aborted]);
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted && this.#held.get(dir) === current)
        return err("the wait for the lock was cancelled");
    }
    let open: () => void = () => {};
    this.#held.set(
      dir,
      new Promise<void>((resolve) => {
        open = resolve;
      }),
    );
    let released = false;
    return ok(async () => {
      if (released) return;
      released = true;
      this.#held.delete(dir);
      open();
    });
  };

  tmuxHasSession = async (name: string) => this.tmux.has(name);
  pidAlive = (pid: number) => this.alive.has(pid);
  /** The session's server pid; a session never seen gets a new live one. */
  serverPid = async (sessionId: string) => {
    if (this.noServer) return null;
    let pid = this.servers.get(sessionId);
    if (pid === undefined) {
      pid = this.#next++;
      this.servers.set(sessionId, pid);
      this.alive.add(pid);
    }
    return pid;
  };
}
