/** The ways `stopSshd` touches the world; a test replaces them. */
export type StopIo = {
  signal: (sig: NodeJS.Signals) => void;
  gone: () => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  remove: () => void;
};

/** How long sshd gets to stop after SIGTERM before SIGKILL. */
const TERM_MS = 5_000;
/** The longest wait for the exit after SIGKILL; a host that cannot reap by then has a larger fault. */
const KILL_MS = 45_000;

async function until(io: StopIo, totalMs: number): Promise<boolean> {
  const deadline = io.now() + totalMs;
  while (!io.gone() && io.now() < deadline) await io.sleep(25);
  return io.gone();
}

/**
 * Stops the detached sshd, waits until it has exited, then removes its directory. SIGKILL
 * goes out after 5 s of waiting on SIGTERM. The directory is removed only once the exit is
 * confirmed, so a slow child cannot write into it again. A wait of KILL_MS after SIGKILL
 * ends in an error, with the directory kept, so the poll never runs without end.
 */
export async function stopSshd(io: StopIo): Promise<void> {
  try {
    io.signal("SIGTERM");
  } catch {
    // The child may be gone already; `gone` decides.
  }
  if (!(await until(io, TERM_MS))) {
    try {
      io.signal("SIGKILL");
    } catch {
      // As above.
    }
    if (!(await until(io, KILL_MS))) throw new Error("sshd did not exit after SIGKILL");
  }
  io.remove();
}
