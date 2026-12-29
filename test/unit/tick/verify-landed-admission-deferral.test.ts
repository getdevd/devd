import { describe, expect, test } from "bun:test";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const DEFERRED = [
  "refused automatic-fill: admission deferred: lock /h/locks/spawn.lock is held by pid 7; gave up after 5000 ms",
  "refused automatic-fill: admission deferred: admission deadline expired",
];

describe("verifyLanded: a held spawn lock or an ended admission deadline", () => {
  for (const stderr of DEFERRED) {
    test(`defers without a tick error, then starts: ${stderr.slice(-30)}`, async () => {
      const w = world();
      w.engineer();
      w.land(C1);
      let refusing = true;
      const real = w.ctx.seams.spawn;
      Object.assign(w.ctx.seams, {
        spawn: async (argv: string[], repo: string) =>
          refusing ? { exitCode: 1, stdout: "", stderr: `${stderr}\n` } : real(argv, repo),
      });
      for (let pass = 0; pass < 2; pass++) await w.run();
      expect(w.errors()).toHaveLength(0);
      expect(w.store.runningSessions().some((r) => r.verifier === true)).toBe(false);
      refusing = false;
      await w.run();
      expect(w.errors()).toHaveLength(0);
      expect(w.store.runningSessions().filter((r) => r.verifier === true)).toHaveLength(1);
    });
  }
});
