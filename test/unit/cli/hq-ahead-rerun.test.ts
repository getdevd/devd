import { describe, expect, test } from "bun:test";
import {
  type AfterDeps,
  afterHqAhead,
  EXIT_HQ_AHEAD_BEFORE_RUN,
  type HqAhead,
  newHqAhead,
  runWithHqWait,
} from "../../../src/cli/hq-ahead.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LATEST_SCHEMA_VERSION } from "../../../src/core/store.ts";
import { ran } from "../../helpers/fake-transport.ts";

const OWN = "/x/0.9.210/devd";
const NEW = "/x/0.9.211/devd";
const LINK = "/h/.local/bin/devd";
const SESSION = { HOME: "/h", DEVD_SESSION_ID: "s1" };
const START = 1_000_000;

type Spawned = {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  inherit: boolean;
  timeoutMs: number | undefined;
};

/** Fakes: the link names the own binary for `polls` reads, then the new one (never with -1). */
function rig(
  o: { polls?: number; env?: Record<string, string>; codes?: number[]; spawnMs?: number } = {},
) {
  const clock = new FakeClock(START);
  let reads = 0;
  const spawned: Spawned[] = [];
  const codes = [...(o.codes ?? [])];
  let err = "";
  const deps: AfterDeps = {
    clock,
    env: o.env ?? SESSION,
    cwd: "/w",
    err: (t) => {
      err += t;
    },
    execPath: OWN,
    realpath: (p) => {
      if (p !== LINK) return p;
      reads++;
      const polls = o.polls ?? 3;
      return polls >= 0 && reads > polls ? NEW : OWN;
    },
    executable: () => true,
    spawn: async (argv, opts) => {
      spawned.push({
        argv,
        env: { ...opts.env },
        inherit: opts.inherit,
        timeoutMs: opts.timeoutMs,
      });
      clock.advance(o.spawnMs ?? 0);
      return codes.shift() ?? 0;
    },
  };
  return { deps, clock, spawned, err: () => err };
}

function aheadBox(over: Partial<HqAhead> = {}): HqAhead {
  return {
    ...newHqAhead(),
    ahead: { protocol: 1, schema: LATEST_SCHEMA_VERSION + 1, reply: ran(8).value },
    ...over,
  };
}

describe("after a command met a newer HQ", () => {
  test("before the run: it waits for the link to change, then runs the command again with it", async () => {
    for (const code of [0, 3]) {
      const r = rig({ codes: [code] });
      const argv = ["tell", "tl:p", "hi"];
      const box = newHqAhead();
      // The entry point's path: the command notes the newer HQ, then the wait follows.
      const exit = await runWithHqWait(
        argv,
        box,
        async () => {
          Object.assign(box, aheadBox());
          return EXIT_HQ_AHEAD_BEFORE_RUN;
        },
        () => r.deps,
      );
      expect(exit).toBe(code);
      expect(r.spawned).toHaveLength(1);
      expect(r.spawned[0]?.argv).toEqual([NEW, ...argv]);
      expect(r.spawned[0]?.inherit).toBe(true);
      expect(r.spawned[0]?.env.DEVD_SCHEMA_WAIT_UNTIL).toBe(String(START + 300_000));
      const waits = r
        .err()
        .split("\n")
        .filter((l) => l.includes("waiting up to"));
      expect(waits).toHaveLength(1);
      expect(waits[0]).toContain(`schema ${LATEST_SCHEMA_VERSION + 1}`);
      expect(waits[0]).toContain(`schema ${LATEST_SCHEMA_VERSION}`);
      expect(r.clock.now() - START).toBeGreaterThanOrEqual(15_000);
      expect(r.clock.now() - START).toBeLessThanOrEqual(20_000);
    }
  });

  test("mid-run: ship and review run again after a refused op; done does not", async () => {
    for (const argv of [
      ["ship", "MOX-9", "--follow"],
      ["review", "--card", "MOX-9"],
    ]) {
      const r = rig({ codes: [0] });
      expect(await afterHqAhead(argv, 1, aheadBox({ opRefused: true }), r.deps)).toBe(0);
      expect(r.spawned.map((s) => s.argv)).toEqual([[NEW, ...argv]]);
    }
    const r = rig();
    expect(await afterHqAhead(["done"], 1, aheadBox({ opRefused: true }), r.deps)).toBe(1);
    expect(r.spawned).toEqual([]);
  });

  test("only events refused: they are sent through the new binary, and the command is not run again", async () => {
    const r = rig();
    const events = [
      { kind: "review.verdict", data: { card: "MOX-9" } },
      { kind: "review.call", data: { card: "MOX-9" } },
    ];
    const exit = await afterHqAhead(["review", "--card", "MOX-9"], 0, aheadBox({ events }), r.deps);
    expect(exit).toBe(0);
    expect(r.spawned.map((s) => s.argv)).toEqual(
      events.map((e) => [NEW, "hq-forward", "appendEvent", JSON.stringify(e)]),
    );
    expect(r.spawned.every((s) => !s.inherit)).toBe(true);
  });

  test("each send is bounded by the deadline, and an event left at the deadline is printed", async () => {
    const r = rig({
      env: { ...SESSION, DEVD_SCHEMA_WAIT_UNTIL: String(START + 20_000) },
      spawnMs: 4_000,
    });
    const events = [1, 2, 3].map((n) => ({ kind: "review.call", data: { n } }));
    const exit = await afterHqAhead(["review", "--card", "MOX-9"], 0, aheadBox({ events }), r.deps);
    expect(exit).toBe(8);
    expect(r.spawned.map((s) => s.timeoutMs)).toEqual([10_000, 6_000]);
    expect(r.spawned.every((s) => s.env.DEVD_SCHEMA_WAIT_UNTIL === String(START + 20_000))).toBe(
      true,
    );
    expect(r.err()).toContain(JSON.stringify(events[2]));
    expect(r.err()).not.toContain(JSON.stringify(events[0]));
  });

  test("the link never changes: at the deadline the kept events are printed and the exit is 8", async () => {
    const r = rig({ polls: -1 });
    const events = [{ kind: "command.ok", data: { card: "MOX-9" } }];
    const exit = await afterHqAhead(["review", "--card", "MOX-9"], 0, aheadBox({ events }), r.deps);
    expect(exit).toBe(8);
    expect(r.spawned).toEqual([]);
    expect(r.err()).toContain(JSON.stringify(events[0]));
    expect(r.err()).toContain("did not change by the deadline");
    expect(r.err()).toContain("devd machine sync");
    expect(r.clock.now() - START).toBeGreaterThanOrEqual(300_000);
  });

  test("a link that changed is not used after the deadline", async () => {
    const past = rig({ polls: 0, env: { ...SESSION, DEVD_SCHEMA_WAIT_UNTIL: String(START - 1) } });
    expect(
      await afterHqAhead(["tell", "tl:p", "hi"], EXIT_HQ_AHEAD_BEFORE_RUN, aheadBox(), past.deps),
    ).toBe(8);
    expect(past.spawned).toEqual([]);
    // The sends use up the time: the re-run is not started.
    const late = rig({
      polls: 0,
      spawnMs: 25_000,
      env: { ...SESSION, DEVD_SCHEMA_WAIT_UNTIL: String(START + 20_000) },
    });
    const events = [{ kind: "review.call", data: {} }];
    const box = aheadBox({ opRefused: true, events });
    expect(await afterHqAhead(["ship", "MOX-9"], 1, box, late.deps)).toBe(8);
    expect(late.spawned.map((s) => s.argv[1])).toEqual(["hq-forward"]);
    expect(late.err()).toContain("did not change by the deadline");
  });

  test("the deadline in the env is kept", async () => {
    const r = rig({
      polls: -1,
      env: { ...SESSION, DEVD_SCHEMA_WAIT_UNTIL: String(START + 10_000) },
    });
    expect(await afterHqAhead(["verify"], EXIT_HQ_AHEAD_BEFORE_RUN, aheadBox(), r.deps)).toBe(8);
    expect(r.clock.now()).toBe(START + 10_000);
  });

  test("a hook, a stdin reader and a call outside a session are not run again", async () => {
    const hook = rig();
    expect(await afterHqAhead(["hook", "Stop"], 0, aheadBox({ opRefused: true }), hook.deps)).toBe(
      0,
    );
    expect(hook.err()).toBe("");
    expect(hook.spawned).toEqual([]);
    const stdin = rig();
    const read = aheadBox({ opRefused: true, stdinRead: true });
    expect(await afterHqAhead(["proof", "MOX-9"], 1, read, stdin.deps)).toBe(8);
    expect(stdin.spawned).toEqual([]);
    const bare = rig({ env: { HOME: "/h" } });
    expect(await afterHqAhead(["doctor"], 1, aheadBox({ opRefused: true }), bare.deps)).toBe(8);
    expect(bare.spawned).toEqual([]);
    expect(bare.clock.now()).toBe(START);
  });

  test("without a newer HQ nothing is added", async () => {
    const r = rig();
    expect(await afterHqAhead(["verify"], 1, newHqAhead(), r.deps)).toBe(1);
    expect(r.err()).toBe("");
    expect(r.spawned).toEqual([]);
  });
});
