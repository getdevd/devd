import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { err, ok, type Result } from "../../src/core/result.ts";
import { type NewSession, Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import type { ExecOptions, Transport, TransportError } from "../../src/remote/transport.ts";
import type {
  PaneReading,
  SessionError,
  SessionRunner,
  SessionStatus,
} from "../../src/sessions/runner.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { FakeSessionRunner } from "./fake-runner.ts";
import { ran } from "./fake-transport.ts";
import { tempDir } from "./tmp.ts";

const RIG_NOW = 1_800_000_000_000;
const H = 3_600_000;
const KEY = "/keys/k";
const QUIET_PANE = ["", "─".repeat(40), "❯ ", "─".repeat(40)].join("\n");

/** One session row: where it runs, its stored state, and what each read of it returns. */
export type RigRow = {
  readonly card: string;
  readonly machine: "hq" | "vm";
  readonly gone?: true;
  /** One unacked message to the session's name, sent an hour before the scan. */
  readonly unread?: true;
  readonly status?: Result<SessionStatus, SessionError>;
  readonly activity?: Result<PaneReading, SessionError>;
  readonly idle?: Result<number | null, SessionError>;
  readonly pane?: Result<string, SessionError>;
};

/** One call the transport got: the machine, the argv and the stdin it carried. */
type RigCall = {
  readonly machine: string;
  readonly argv: readonly string[];
  readonly stdin: string;
};

let seq = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

function baseDeps(
  home: string,
  runner: SessionRunner,
  stdin: string,
  clock: FakeClock = new FakeClock(RIG_NOW),
): CliDeps & { text: () => { out: string; err: string } } {
  let out = "";
  let errText = "";
  return {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      errText += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => stdin,
    text: () => ({ out, err: errText }),
  };
}

function seedReads(runner: FakeSessionRunner, id: string, r: RigRow): void {
  runner.statusOf.set(id, r.status ?? ok("running"));
  runner.activityOf.set(id, r.activity ?? ok({ quiet_s: 0, tool_running: false }));
  runner.idleOf.set(id, r.idle ?? ok(null));
  runner.paneOf.set(id, r.pane ?? ok(QUIET_PANE));
}

function openStore(home: string): Store {
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(RIG_NOW - H));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

/** A devd home with the config `configOf` writes for it. */
function home(configOf: (devd: string) => object): string {
  const dir = tempDir();
  const devd = join(dir, ".devd");
  mkdirSync(devd);
  writeFileSync(join(devd, "config.json"), JSON.stringify(configOf(devd)));
  return dir;
}

/**
 * HQ and one worker `vm`, each with its own store and fake runner. HQ's transport runs
 * `devd worker <verb>` in this process against the worker's home, so a scan goes through the
 * real remote runner, worker client and worker command. `setDown` makes every transport call
 * fail with that error, as an unreachable machine would.
 */
export function scanRig(rows: readonly RigRow[]) {
  const hqHome = home((devd) => ({
    claude_model: "claude-opus-5-5",
    log_path: join(devd, "hq.log"),
    machines: {
      hq: { slots: 4 },
      vm: { slots: 4, ssh: { host: "vm.net", user: "dev", key: KEY } },
    },
  }));
  const logPath = join(hqHome, ".devd", "hq.log");
  const vmHome = home(() => ({ claude_model: "claude-opus-5-5" }));
  const unused = async () => {
    throw new Error("a scan runs no devd call");
  };
  const hqRunner = new FakeSessionRunner(unused);
  const vmRunner = new FakeSessionRunner(unused);
  const hqStore = openStore(hqHome);
  const vmStore = openStore(vmHome);
  const ids = new Map<string, string>();
  for (const r of rows) {
    const id = nextId();
    ids.set(r.card, id);
    const row: NewSession = {
      session_id: id,
      name: `eng:${r.card}`,
      role: "engineer",
      card_id: r.card,
      project: "p",
      machine: r.machine,
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    };
    hqStore.insertSession(row);
    if (r.gone === true) hqStore.recordSessionExit(id, null);
    if (r.unread === true)
      hqStore.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:p",
        to: `eng:${r.card}`,
        text: "hi",
      });
    if (r.machine === "vm") vmStore.insertSession({ ...row, machine: "hq" });
    seedReads(r.machine === "vm" ? vmRunner : hqRunner, id, r);
  }
  hqStore.close();
  vmStore.close();
  const calls: RigCall[] = [];
  let down: TransportError | null = null;
  let old = false;
  let workerClock: FakeClock | undefined;
  /** `devd <argv>` in this process, in `dir`'s home, with `stdin` as its request. */
  async function run(
    dir: string,
    runner: SessionRunner,
    argv: readonly string[],
    stdin: string,
    clock?: FakeClock,
  ) {
    const deps = { ...baseDeps(dir, runner, stdin, clock), transport };
    const code = await main(argv, deps);
    return { code, ...deps.text() };
  }
  const transport: Transport = {
    async exec(machine: string, argv: readonly string[], opts: ExecOptions) {
      calls.push({ machine, argv, stdin: opts.stdin ?? "" });
      if (down !== null) return err(down);
      // A worker older than the scan verb: its real command refuses a verb it does not have.
      const verb = old && argv[2] === "scan" ? ["worker", "a-verb-this-devd-lacks"] : argv.slice(1);
      const r = await run(vmHome, vmRunner, verb, opts.stdin ?? "", workerClock);
      return ran(r.code, r.out, r.err);
    },
  };
  /** `devd scan` on HQ; with `clock`, HQ's own session reads count their deadline on it. */
  const scan = (clock?: FakeClock) => {
    if (clock !== undefined) hqRunner.scanClock = clock;
    return run(hqHome, hqRunner, ["scan", "--tl", "p", "--json"], "", clock);
  };
  /** `devd worker <verb>` on the worker, with `request` as its stdin and `clock` as its clock. */
  const worker = (verb: string, request: unknown, clock?: FakeClock) =>
    run(
      vmHome,
      vmRunner,
      ["worker", verb],
      typeof request === "string" ? request : JSON.stringify(request),
      clock,
    );
  const logLines = (): Record<string, unknown>[] =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l))
      : [];
  return {
    scan,
    worker,
    /** The worker's devd home. */
    vmHome,
    hqRunner,
    vmRunner,
    /** The session id of a card's row. */
    id: (card: string): string => {
      const id = ids.get(card);
      if (id === undefined) throw new Error(`no row for ${card}`);
      return id;
    },
    calls,
    logLines,
    setDown: (e: TransportError | null) => {
      down = e;
    },
    /** The clock the worker's commands run on, so a test can move the worker's deadline. */
    setWorkerClock: (clock: FakeClock) => {
      workerClock = clock;
    },
    /** While on, the worker runs a devd that has no `scan` verb. */
    setOldWorker: (on: boolean) => {
      old = on;
    },
  };
}
