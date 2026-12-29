import { type Cancel, FakeClock, systemClock } from "../../src/core/clock.ts";

/**
 * A FakeClock for tests that hand a fake clock to code that starts real processes
 * (git, a check command). Time still moves only through `advance`, so the logic under
 * test stays deterministic. But each timer is also armed on the real clock for the
 * same number of milliseconds, and whichever fires first runs it. The only timer in
 * src/ is run()'s process timeout, so a real child that hangs is still killed (its
 * whole process group) and reaped at its own timeout, even when the test never moves
 * the fake clock.
 */
export class SupervisedClock extends FakeClock {
  override timer(ms: number, fn: () => void): Cancel {
    let fired = false;
    const once = () => {
      if (fired) return;
      fired = true;
      fn();
    };
    const cancelFake = super.timer(ms, once);
    const cancelReal = systemClock.timer(ms, once);
    return () => {
      cancelFake();
      cancelReal();
    };
  }
}
