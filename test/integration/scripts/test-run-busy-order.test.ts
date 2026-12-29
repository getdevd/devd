/**
 * scripts/test-run.sh on a busy host: the hang file moves the injected clock only after the
 * test saw it start (the helper is test/helpers/killed-gate.ts).
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { waitForFile } from "../../helpers/race.ts";
import { TEST_MS } from "../../helpers/test-run-fixture.ts";

test(
  "the clock stays at its start until the test releases the started file",
  async () => {
    // Loaded inside the test: a base without the helper fails by assertion, not by a load error.
    const mod = await import("../../helpers/killed-gate.ts").catch(() => null);
    expect(mod?.heldKilledGate).toBeDefined();
    const held = mod?.heldKilledGate({ DEVD_TEST_RUN_LOAD_CMD: "echo 6" });
    if (held === undefined) return;
    try {
      await waitForFile(held.started, 20_000);
      // The file runs and has not moved the clock: the clock file is not written yet.
      expect(existsSync(held.now)).toBe(false);
      expect(
        existsSync(held.reads) ? readFileSync(held.reads, "utf8").split("\n") : [],
      ).not.toContain("6000");
      held.release();
      const r = await held.ran;
      expect(r.out).toContain("inconclusive: machine busy (load 6 on 8 cores)");
      expect(r.code).toBe(3);
    } finally {
      // On a failure above the file is let go, so the gate ends; wait for it.
      held.release();
      await Promise.allSettled([held.ran]);
    }
  },
  TEST_MS,
);
