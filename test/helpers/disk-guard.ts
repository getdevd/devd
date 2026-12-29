/**
 * The tick pauses under 15 GiB of free space on the disk of its store, and the gate runs on a
 * 16 GiB tmpfs, so a tick that a test runs as a child process (the real binary) did nothing once
 * the run held 1 GiB there. The preload cannot reach a child, so a test that runs the binary puts
 * this critical line in the `hq` machine of its home config. Nothing in the product reads it
 * differently: it is the config key of the guard.
 */
export function pinnedHq(slots: number) {
  return { slots, disk: { critical_free_gib: 1 } };
}
