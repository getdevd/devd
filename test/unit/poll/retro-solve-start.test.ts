import { describe, expect, test } from "bun:test";
import { activeClaim, claimPeriod, ownedWrite } from "../../../src/poll/retro-solve-claim.ts";
import { startSolveChildren } from "../../../src/poll/retro-solve-start.ts";
import { configOf, PERIOD, world } from "../../helpers/retro-solve-world.ts";

const DAY = 86_400_000;

function rig(alive: (pid: number) => boolean = () => true) {
  const w = world();
  w.queue();
  const started: Record<string, string>[] = [];
  let next = 5000;
  const warnings: string[] = [];
  const run = (start?: (env: Readonly<Record<string, string>>) => { pid: number }) =>
    startSolveChildren({
      store: w.store,
      config: configOf(),
      alive: (p) => alive(p.pid),
      start:
        start ??
        ((env) => {
          started.push({ ...env });
          next += 1;
          return { pid: next };
        }),
      warn: (l) => warnings.push(l),
    });
  return { w, started, run, warnings };
}

describe("the poll starts the slow loop", () => {
  test("it claims the period with a token before it starts one child", () => {
    const r = rig();
    expect(r.run()).toEqual([PERIOD]);
    expect(r.started).toHaveLength(1);
    const claim = activeClaim(r.w.store, PERIOD);
    expect(r.started[0]?.DEVD_RETRO_SOLVE_TOKEN).toBe(claim?.token ?? "none");
    expect(r.started[0]?.DEVD_RETRO_SOLVE_PERIOD).toBe(PERIOD);
    // The child, not the poll, now owns the claim.
    expect(claim?.owner.pid).toBe(5001);
  });

  test("a second poll while the child lives starts nothing, even a week later", () => {
    const r = rig();
    r.run();
    r.w.clock.advance(7 * DAY);
    expect(r.run()).toEqual([]);
    expect(r.started).toHaveLength(1);
  });

  test("competing polls share one admission: only the first claim wins", () => {
    const r = rig();
    const a = claimPeriod(r.w.store, PERIOD, { pid: 1, started: null }, () => true);
    const b = claimPeriod(r.w.store, PERIOD, { pid: 2, started: null }, () => true);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(false);
    expect(r.run()).toEqual([]);
  });

  test("a start that fails releases the claim, and a later poll starts the child", () => {
    const r = rig();
    expect(
      r.run(() => {
        throw new Error("no process");
      }),
    ).toEqual([]);
    expect(activeClaim(r.w.store, PERIOD)).toBeNull();
    expect(r.warnings.join()).toContain("not started");
    expect(r.run()).toEqual([PERIOD]);
  });

  test("a child that is confirmed dead is replaced, and its late write is refused", () => {
    const dead = new Set<number>();
    const r = rig((pid) => !dead.has(pid));
    r.run();
    const first = activeClaim(r.w.store, PERIOD);
    dead.add(5001);
    expect(r.run()).toEqual([PERIOD]);
    const second = activeClaim(r.w.store, PERIOD);
    expect(second?.token).not.toBe(first?.token);
    expect(() =>
      ownedWrite(r.w.store, PERIOD, first?.token ?? "", () => r.w.store.appendEvent("x", {})),
    ).toThrow("no longer");
  });

  test("a finished period starts no child; a disabled retro starts none", () => {
    const r = rig();
    r.w.store.appendEvent("retro.solve-done", { period: PERIOD });
    expect(r.run()).toEqual([]);
    const off = world(configOf({ enabled: false }));
    off.queue();
    expect(
      startSolveChildren({
        store: off.store,
        config: configOf({ enabled: false }),
        alive: () => true,
        start: () => {
          throw new Error("never");
        },
        warn: () => {},
      }),
    ).toEqual([]);
  });
});
