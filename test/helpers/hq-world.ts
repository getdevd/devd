import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../src/cli/deps.ts";
import { type HqCall, hqCallOf } from "../../src/cli/hq-call.ts";
import { HQ_OPS, type HqOps } from "../../src/cli/hq-ops.ts";
import { main } from "../../src/cli/router.ts";
import type { FakeClock } from "../../src/core/clock.ts";
import { err, type Result } from "../../src/core/result.ts";
import type { RunOutput } from "../../src/core/run.ts";
import { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import type { ExecOptions, Transport, TransportError } from "../../src/remote/transport.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { ran } from "./fake-transport.ts";
import { tempDir } from "./tmp.ts";

export const SID = "00000000-0000-4000-8000-000000000001";
export const SESSION_ENV = {
  DEVD_SESSION_ID: SID,
  DEVD_SESSION_SECRET: "test-secret",
  DEVD_ROLE: "engineer",
  DEVD_CARD: "MOX-1",
  DEVD_PROJECT: "devd",
};
export const HQ_SSH = { host: "hq.tail.net", user: "dev", key: "/keys/id" };
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const HQ_CONFIG = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "MOX", api_key_env: "K1", states: STATES },
  },
  projects: { devd: { repo: "/r/o/devd", connection: "one" } },
};

/** A home directory with the given config. */
export function homeWith(config: object): string {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  return home;
}

type RunAt = {
  readonly home: string;
  readonly clock: FakeClock;
  readonly env?: Record<string, string>;
  readonly transport?: Transport;
  readonly stdin?: string;
  readonly hqOps?: HqOps | undefined;
  /** The tracker factory; none by default, so a tracker call throws. */
  readonly tracker?: CliDeps["tracker"] | undefined;
  /** The caller's folder; a folder that does not exist by default. */
  readonly cwd?: string;
};

export function depsFor(at: RunAt, out: (t: string) => void, errOut: (t: string) => void): CliDeps {
  return {
    clock: at.clock,
    env: { HOME: at.home, ...at.env },
    cwd: at.cwd ?? "/nonexistent",
    out,
    err: errOut,
    which: () => null,
    tracker:
      at.tracker ??
      (() => {
        throw new Error("no tracker");
      }),
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => at.stdin ?? "",
    transport: at.transport,
    hqOps: at.hqOps,
  };
}

/** Runs the real entry point; `env` is the whole environment besides HOME. */
export async function run(argv: readonly string[], at: RunAt) {
  let out = "";
  let errText = "";
  const code = await main(
    argv,
    depsFor(
      at,
      (t) => {
        out += t;
      },
      (t) => {
        errText += t;
      },
    ),
  );
  return { code, out, err: errText };
}

/** The `HqCall` of a session on a worker whose HQ is `world`: the one `hqStore` gets. */
export function workerCall(world: HqWorld, env: Record<string, string> = SESSION_ENV): HqCall {
  const call = workerCallOrNull(world, env);
  if (call === null) throw new Error("no HQ call");
  return call;
}

/** What `hqCallOf` returns for a worker with an `hq` config and this env: null outside a session. */
export function workerCallOrNull(world: HqWorld, env: Record<string, string>): HqCall | null {
  return hqCallOf(
    depsFor(
      { home: homeWith({ hq: HQ_SSH }), clock: world.clock, env, transport: world },
      () => {},
      () => {},
    ),
  );
}

/**
 * Ops for tests: the shipped ops, `testFail` whose handler throws, and `testTell`, which
 * stores a message on HQ and returns its id and the caller.
 */
export const TEST_HQ_OPS: HqOps = {
  ...HQ_OPS,
  testFail: {
    idempotent: true,
    input: z.strictObject({}),
    output: z.unknown(),
    run: () => {
      throw new Error("the op failed on purpose");
    },
  },
  testTell: {
    idempotent: false,
    input: z.strictObject({ text: z.string() }),
    output: z.strictObject({ id: z.number(), caller: z.string() }),
    run: (store, input, caller) => {
      const { text } = z.strictObject({ text: z.string() }).parse(input);
      const id = store.addMessage({
        kind: "session-tell",
        type: "message",
        from: caller.from,
        to: "tl:devd",
        text,
      });
      return { id, caller: caller.from };
    },
  },
};

export type Call = {
  readonly argv: readonly string[];
  readonly opts: ExecOptions;
  readonly at: number;
};

/**
 * HQ as a transport: each call runs the real devd command from its argv against HQ's own
 * store, with the variables the call carries, as the remote shell would. `devd hq-store`
 * runs with the `hqOps` table of the world.
 */
/**
 * The read an Engineer command on a worker makes first: `card show --forwarded` to refresh its
 * card text. Tests of other HQ calls leave it out.
 */
export const isCardRefresh = (argv: readonly string[]): boolean =>
  argv.includes("show") && argv.includes("--forwarded");

/** Stderr without the warning of a card refresh that HQ could not answer. */
export const withoutRefreshWarning = (err: string): string =>
  err.replace(/^devd: warning: could not refresh card .*\n/gm, "");

/**
 * What a remote shell does with a call: the `NAME=value` words between `env` and `devd` become
 * the env, the first line of stdin is the secret when the shell is the one that reads it, and
 * the rest of stdin is the input of devd.
 */
export function remoteCall(argv: readonly string[], stdin: string | undefined) {
  const at = argv.indexOf("devd");
  const env: Record<string, string> = Object.fromEntries(
    argv
      .slice(argv.indexOf("env") + 1, at)
      .map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]),
  );
  const readsSecret = argv.some((w) => w.includes("read -r DEVD_SESSION_SECRET"));
  const all = stdin ?? "";
  const cut = all.indexOf("\n");
  const secret = readsSecret ? (cut === -1 ? all : all.slice(0, cut)) : "";
  const input = readsSecret ? (cut === -1 ? "" : all.slice(cut + 1)) : all;
  return { at, env, secret, input };
}

export class HqWorld implements Transport {
  readonly calls: Call[] = [];
  /** The stdout the real router printed for each call that ran, in order. */
  readonly replies: string[] = [];
  /** Exit codes of the CLI commands that ran, in order. */
  readonly exitCodes: number[] = [];
  readonly home = homeWith(HQ_CONFIG);
  readonly clock: FakeClock;
  readonly hqOps: HqOps;
  /** Fails the call with this error when it returns one. */
  failIf: (call: Call) => TransportError | null = () => null;
  /** Runs after the command ran on HQ; an error replaces its reply (a lost reply). */
  loseReplyIf: (call: Call) => TransportError | null = () => null;
  /** Variables that replace the ones the call carried: an HQ that speaks another version. */
  override: (call: Call) => Record<string, string> = () => ({});
  /** An HQ whose router is from before `devd hq-store`: it answers that verb as unknown. */
  withoutHqStore = false;
  /** HQ's tracker factory; none by default. */
  tracker: CliDeps["tracker"] | undefined;
  /**
   * sshd sets `SSH_ORIGINAL_COMMAND` for a forced command, so every call from a worker's key
   * carries it. A test of the worker-key gate turns it on.
   */
  workerKey = false;

  constructor(clock: FakeClock, hqOps: HqOps = TEST_HQ_OPS, card = SESSION_ENV.DEVD_CARD) {
    this.clock = clock;
    this.hqOps = hqOps;
    this.store((s) =>
      s.insertSession({
        session_id: SID,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "devd",
        machine: "w1",
        runtime: "claude",
        handle: SID,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  }

  store<T>(body: (s: Store) => T): T {
    const opened = Store.open(join(this.home, ".devd", "devd.db"), this.clock);
    if (!opened.ok) throw new Error("no HQ store");
    try {
      return body(opened.value);
    } finally {
      opened.value.close();
    }
  }

  tell(text: string, to = "eng:MOX-1") {
    return this.store((s) =>
      s.addMessage({ kind: "owner-line", type: "message", from: "owner", to, text }),
    );
  }

  row() {
    return this.store((s) => s.getSession(SID));
  }

  /** The calls that ask for messages, and the ones that change the session row. */
  checks = () => this.calls.filter((c) => c.argv.includes("DEVD_HQ_STATE=check"));
  changes = () =>
    this.calls.filter(
      (c) => c.argv.some((w) => w.startsWith("DEVD_HQ_STATE=")) && !this.checks().includes(c),
    );

  async exec(
    _machine: string,
    argv: readonly string[],
    opts: ExecOptions,
  ): Promise<Result<RunOutput, TransportError>> {
    const call = { argv, opts, at: this.clock.now() };
    this.calls.push(call);
    const failure = this.failIf(call);
    if (failure !== null) return err(failure);
    const at = argv.indexOf("devd");
    const env = Object.fromEntries(
      argv
        .slice(argv.indexOf("env") + 1, at)
        .map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]),
    );
    if (this.withoutHqStore && argv[at + 1] === "hq-store") {
      this.replies.push("");
      this.exitCodes.push(2);
      return ran(2, "", 'devd: unknown command "hq-store"\n');
    }
    // A caller with a secret sends it as the first line of stdin; the remote shell puts it in
    // the env, and the rest is the input of devd.
    const all = opts.stdin ?? "";
    const wrapped = argv.some((arg) => arg.includes("read -r DEVD_SESSION_SECRET"));
    const cut = all.indexOf("\n");
    const secret = wrapped ? (cut === -1 ? all : all.slice(0, cut)) : "";
    const input = wrapped ? (cut === -1 ? "" : all.slice(cut + 1)) : all;
    const res = await run(argv.slice(at + 1), {
      home: this.home,
      clock: this.clock,
      env: {
        ...(this.workerKey ? { SSH_ORIGINAL_COMMAND: argv.join(" ") } : {}),
        ...(secret === "" ? {} : { DEVD_SESSION_SECRET: secret }),
        ...env,
        ...Object.fromEntries(
          Object.entries(this.override(call)).filter(([k]) => Object.hasOwn(env, k)),
        ),
      },
      stdin: input,
      hqOps: this.hqOps,
      tracker: this.tracker,
    });
    this.replies.push(res.out);
    this.exitCodes.push(res.code);
    const lost = this.loseReplyIf(call);
    if (lost !== null) return err(lost);
    return ran(res.code, res.out, res.err);
  }
}
