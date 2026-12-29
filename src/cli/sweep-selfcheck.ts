import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../core/clock.ts";
import { describeConfigError, validateConfig } from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok } from "../core/result.ts";
import { Store } from "../core/store.ts";
import { type SweepDeps, sweepMachines } from "../machines/sweep.ts";
import type { MachineProvider } from "../machines/types.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd sweep-selfcheck <config-copy>

Internal. Runs the idle sweep of this build on a copy of the HQ config with a fake provider, a
fake clock and an empty temp store, and prints one line per case. It reads no live config,
starts no machine and never waits. Exit 0 when every case holds, 1 when one differs.
`;

const MIN = 60_000;
const ALIAS = "chk-w";
const tempDir = (): string => devdTemp("sweep-selfcheck", pidOwner());

type Case = {
  readonly name: string;
  readonly hold: (now: number) => Record<string, unknown>;
  readonly run: (c: Rig) => Promise<string | null>;
};

type Rig = {
  readonly clock: FakeClock;
  /** Polls with the machine idle for `idleMin` minutes; true when the poll stopped it. */
  readonly poll: (idleMin: number) => Promise<boolean>;
  readonly session: () => void;
};

const CASES: readonly Case[] = [
  {
    name: "old keep_running true: kept at 29 minutes, stopped at 31",
    hold: () => ({ keep_running: true }),
    run: async (c) => {
      if (await c.poll(29)) return "stopped at 29 minutes";
      return (await c.poll(31)) ? null : "not stopped at 31 minutes";
    },
  },
  {
    name: "keep_until 2 hours ahead: kept at 31 minutes, stopped after the hold ends",
    hold: (now) => ({ keep_until: new Date(now + 120 * MIN).toISOString() }),
    run: async (c) => {
      if (await c.poll(31)) return "stopped at 31 minutes during the hold";
      c.clock.advance(121 * MIN);
      return (await c.poll(31)) ? null : "not stopped after the hold ended";
    },
  },
  {
    name: "keep_until 5 hours ahead: stopped at 31 minutes",
    hold: (now) => ({ keep_until: new Date(now + 300 * MIN).toISOString() }),
    run: async (c) => ((await c.poll(31)) ? null : "not stopped at 31 minutes"),
  },
  {
    name: "running session row: not stopped at 3 hours",
    hold: () => ({}),
    run: async (c) => {
      c.session();
      c.clock.advance(180 * MIN);
      return (await c.poll(180)) ? "stopped with a live session" : null;
    },
  },
];

const Json = z.record(z.string(), z.unknown());
type Base = { readonly rest: Record<string, unknown>; readonly sweep: Record<string, unknown> };

/** The config copy split into its `sweep` block and the rest; a string is the failure. */
function readBase(path: string): Base | string {
  try {
    const rest = Json.parse(JSON.parse(readFileSync(path, "utf8")));
    const sweep = Json.safeParse(rest.sweep ?? {});
    return sweep.success ? { rest, sweep: sweep.data } : "sweep is not an object";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Runs one case on a fresh store; null when it holds, else what differed. */
async function runCase(base: Base, c: Case, now: number): Promise<string | null> {
  const clock = new FakeClock(now);
  const { idle_minutes: _idle, ...sweep } = base.sweep;
  const { hq: _hq, release, ...rest } = base.rest;
  // The copy has its own machines map, so it must not keep a sync list that names other machines.
  const { sync_machines: _sync, ...releaseRest } = Json.safeParse(release).data ?? {};
  const raw = {
    ...rest,
    ...(release === undefined ? {} : { release: releaseRest }),
    sweep,
    machines: {
      hq: { slots: 1 },
      [ALIAS]: {
        slots: 1,
        ssh: { host: "vm.invalid", user: "dev", key: "/keys/none" },
        provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a@b.c" },
        ...c.hold(clock.now()),
      },
    },
  };
  const loaded = validateConfig("config-copy", raw);
  if (!loaded.ok) return `the config did not load: ${describeConfigError(loaded.error)}`;
  const opened = Store.openAt(join(tempDir(), "devd.db"), loaded.value, clock);
  if (!opened.ok) return "store did not open";
  const store = opened.value;
  try {
    let stops = 0;
    const provider: MachineProvider = {
      async start() {
        return ok(undefined);
      },
      async stop() {
        stops++;
        return ok(undefined);
      },
      async identity() {
        return ok({ id: "unused", probe: ["true"] });
      },
      async status() {
        return ok({ state: "running", raw: "RUNNING" });
      },
    };
    const worker: SweepDeps["worker"] = {
      async live() {
        return ok({ result: "ok", sessions: [], foreign: [], load1: 0.1, cores: 4 });
      },
      async status() {
        return err({ kind: "no-answer", detail: "no answer" });
      },
    };
    const deps: SweepDeps = {
      config: loaded.value,
      store,
      clock,
      providers: () => provider,
      logger: new MemoryLogger(clock),
      worker,
      lockDir: tempDir(),
      warn: () => {},
    };
    const poll = async (idleMin: number): Promise<boolean> => {
      store.setMachinePower({
        machine: ALIAS,
        state: "running",
        changed_at: clock.now() - 120 * MIN,
        idle_polls: 5,
        idle_since: clock.now() - idleMin * MIN,
      });
      const before = stops;
      await sweepMachines(deps);
      return stops > before;
    };
    const session = (): void =>
      store.insertSession({
        session_id: "00000000-0000-4000-8000-000000000001",
        name: "eng:X-1",
        role: "engineer",
        card_id: null,
        project: "p1",
        machine: ALIAS,
        runtime: "remote",
        handle: "h",
        cwd: "/r",
        status: "running",
        started_at: 1,
      });
    return await c.run({ clock, poll, session });
  } finally {
    store.close();
  }
}

/** `devd sweep-selfcheck`: the idle stop rule of this build, run on fakes. Not listed in help. */
export async function sweepSelfcheckCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd sweep-selfcheck: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const base = readBase(parsed.value.positionals[0]);
  if (typeof base === "string") {
    deps.err(`devd sweep-selfcheck: cannot read the config copy: ${base}\n`);
    return EXIT_USAGE;
  }
  let failed = false;
  for (const c of CASES) {
    let why: string | null;
    try {
      why = await runCase(base, c, deps.clock.now());
    } catch (e) {
      why = `error: ${e instanceof Error ? e.message : String(e)}`;
    }
    deps.out(
      `case ${why === null ? "ok  " : "FAIL"}: ${c.name}${why === null ? "" : ` (${why})`}\n`,
    );
    if (why !== null) {
      failed = true;
      break;
    }
  }
  return failed ? EXIT_FAIL : EXIT_OK;
}
