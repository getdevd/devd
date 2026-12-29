import { Database } from "bun:sqlite";
import { join } from "node:path";
import { main } from "../../src/cli/router.ts";
import { FakeClock } from "../../src/core/clock.ts";
import type { ExecOptions, Transport } from "../../src/remote/transport.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith, SESSION_ENV, SID } from "./hq-world.ts";

export const START = 1_000_000;
const ACTIVE = JSON.stringify({ stop_hook_active: true });
export const NEVER = new Promise<never>(() => {});

/** Yields one event-loop turn (no timer). */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The exit code of a hook that ends within a few thousand turns; null for one that is still held. */
export async function ends(hook: Promise<number>): Promise<number | null> {
  const seen: { code: number | null } = { code: null };
  void hook.then((c) => {
    seen.code = c;
  });
  for (let i = 0; i < 5_000 && seen.code === null; i++) await turn();
  return seen.code;
}

/** Most turns the hook gets to reach the call that a test holds. */
const MAX_TURNS = 200_000;

/** Lets the hook run, a turn at a time, until `ok` holds. */
export async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < MAX_TURNS && !ok(); i++) await turn();
  if (!ok()) throw new Error("the hook never reached the expected call");
}

const opOf = (argv: readonly string[]) =>
  argv.find((w) => w.startsWith("DEVD_HQ_STATE="))?.slice("DEVD_HQ_STATE=".length) ?? "";

type Reply = ReturnType<Transport["exec"]>;
type Hold = (op: string, n: number) => Reply | null;

/**
 * One Engineer or TL on a worker whose HQ is a world. `hold` may answer a call with a
 * promise that never settles; `cost` is the fake time the n-th call takes.
 */
export function world(
  role: string,
  opts: { message?: boolean; stdin?: () => Promise<string> } = {},
) {
  const clock = new FakeClock(START);
  const hq = new HqWorld(clock);
  const db = new Database(join(hq.home, ".devd", "devd.db"));
  db.run("UPDATE sessions SET role = ?", [role]);
  db.close();
  // The cases test the limits, not the nudge: an outcome ends the nudge.
  hq.store((s) => s.appendEvent("card.done", { session: SID, card: "MOX-1" }));
  if (opts.message === true) hq.tell("hello", "eng:MOX-1");
  const seen: string[] = [];
  let hold: Hold = () => null;
  let cost: (n: number) => number = () => 0;
  let fail: (op: string) => boolean = () => false;
  const transport: Transport = {
    async exec(machine, argv, o: ExecOptions) {
      const n = seen.length + 1;
      const op = opOf(argv);
      seen.push(op);
      const held = hold(op, n);
      if (held !== null) return held;
      clock.advance(cost(n));
      if (fail(op)) return { ok: false, error: { kind: "unreachable", detail: "down" } };
      return hq.exec(machine, argv, o);
    },
  };
  const out: string[] = [];
  const errs: string[] = [];
  const start = (stdin = ACTIVE) => {
    const deps = depsFor(
      {
        home: homeWith({ hq: HQ_SSH }),
        clock,
        env: { ...SESSION_ENV, DEVD_ROLE: role },
        transport,
        stdin,
      },
      (t) => out.push(t),
      (t) => errs.push(t),
    );
    const readStdin = opts.stdin ?? deps.readStdin;
    return main(["hook", "Stop"], { ...deps, readStdin });
  };
  return {
    clock,
    hq,
    seen,
    out,
    errs,
    start,
    hold: (h: Hold) => {
      hold = h;
    },
    cost: (c: (n: number) => number) => {
      cost = c;
    },
    fail: (f: (op: string) => boolean) => {
      fail = f;
    },
  };
}
