import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { bothStages } from "../../helpers/two-stage.ts";

const CARD = "MOX-1";
/**
 * The file's cases run one after the other. Each full verify waits for at most 9 git
 * commands at GIT_MS, and the 2 repo commands at COMMAND_MS: 9 x 1 s + 2 x 2 s = 13 s. The
 * file has 5 full verifies (65 s) and 2 refusals that stop after 3 git commands (6 s); the
 * sandbox template builds once, 4 git commands at 10 s (40 s). That is 111 s in all; the
 * manifest budget and each case's deadline are 125 s. The commands that run end in about
 * a second.
 *
 * The event cases at the end add two full verifies (9 x 0.3 s + 2 x 0.4 s = 3.5 s each), one
 * lint refusal (at most 9 x 0.3 s = 2.7 s) and one dirty-tree refusal (3 x 0.3 s = 0.9 s):
 * 10.6 s, so 121.6 s in all. The passing case reuses the figures case's verify.
 */
const COMMAND_MS = 2_000;
const GIT_MS = 1_000;
const SLOW = 125_000;
/** The deadlines of the event cases below: local git and a bare `exit` end far inside them. */
const EVENT_GIT_MS = 300;
const EVENT_COMMAND_MS = 400;

/** The figures a gate run writes at DEVD_TEST_LOAD_FILE, as the test command of these cases does. */
const LOAD_LINES = [
  "rule\tforeign busy cores",
  "gate_wait_s\t0.8",
  "run_s\t2.2",
  "cores\t4",
  "load_start\t1.0",
  "load_end\t3.6",
  "own_load\t2.80",
  "pressure_start\tsome avg10=0.50 avg60=0.10 avg300=0.00 total=1",
  "pressure_end\tunavailable",
  "foreign_admission\t0.40",
  "foreign_test\t0.80",
  "cap\tunset",
  "slowest\ta.test.ts=1.5,b.test.ts=0.5",
]
  .map((l) => `${l}\\n`)
  .join("");

/** A test command that records what it was given, and writes the load figures. */
const RECORD = (rec: string) =>
  `printf '%s' "\${DEVD_TEST_RUN_JOBS-UNSET}" > '${rec}.jobs'; ` +
  `printf '%s' "$DEVD_VERIFY_PID" > '${rec}.pid'; ` +
  `printf '${LOAD_LINES}' > "$DEVD_TEST_LOAD_FILE"`;

const CLOCK_START = 1_000_000;
/** What the timed test command says the run took, and what it reports as admission wait. */
const RUN_TOTAL_MS = 2200;

/**
 * A clock that reads a file: the timed test command moves it by writing the file, so the
 * run time is specified, not measured. Timers stay supervised, so real child deadlines hold.
 */
class FileClock extends SupervisedClock {
  readonly #file: string;
  constructor(file: string) {
    super(CLOCK_START);
    this.#file = file;
  }
  override now(): number {
    return Number(readFileSync(this.#file, "utf8"));
  }
}

/** The same command, which first moves the file clock by 2.2 s, as if its run took that long. */
const TIMED = (rec: string) =>
  `echo ${CLOCK_START + RUN_TOTAL_MS} > '${rec}.clock'; ${RECORD(rec)}`;

/** A sandbox whose test command is `script(rec)`, `rec` being a path in the sandbox's own scratch dir. */
async function setup(
  script: (rec: string) => string,
  config: Record<string, unknown> = {},
  timed = false,
  commandMs = COMMAND_MS,
) {
  const repo = await SandboxRepo.create();
  const rec = join(repo.scratch, "rec");
  repo.config({ test: ["sh", "-c", script(rec)], command_timeout_ms: commandMs, ...config });
  const clockFile = `${rec}.clock`;
  writeFileSync(clockFile, `${CLOCK_START}\n`);
  return { repo, clock: timed ? new FileClock(clockFile) : new SupervisedClock(CLOCK_START), rec };
}

async function verify(
  repo: SandboxRepo,
  clock: SupervisedClock,
  env: Record<string, string> = {},
  gitMs = GIT_MS,
) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { ...repo.env(), ...env },
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("devd verify never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("devd verify never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
    gitTimeoutMs: gitMs,
  };
  const code = await bothStages(
    ["verify", "--card", CARD, "--check", repo.check({ no_behaviour: "a refactor" })],
    deps,
  );
  return { code, out, err };
}

/** The data of the `verify.attempt` events in the sandbox's store. */
function attemptEvents(repo: SandboxRepo, clock: SupervisedClock): Record<string, unknown>[] {
  const store = Store.open(join(repo.home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return store.value
      .eventsOfKind("verify.attempt")
      .map((e) => (typeof e.data === "string" ? JSON.parse(e.data) : e.data));
  } finally {
    store.value.close();
  }
}

describe("devd verify: the test-tier cap", () => {
  // The precedence and the invalid values are unit-tested on resolveTestJobs; here the value
  // is shown to reach the real test command, from the env var and from the config.
  const cases: readonly {
    readonly name: string;
    readonly env: Record<string, string>;
    readonly config: number | undefined;
    readonly reaches: string;
  }[] = [
    { name: "the config value reaches the test command", env: {}, config: 2, reaches: "2" },
    {
      name: "the env var overrides the config value and reaches the test command",
      env: { DEVD_TEST_RUN_JOBS: "5" },
      config: 2,
      reaches: "5",
    },
  ];
  for (const c of cases) {
    test(
      c.name,
      async () => {
        const { repo, clock, rec } = await setup(
          RECORD,
          c.config === undefined ? {} : { verify: { test_jobs: c.config } },
        );
        const res = await verify(repo, clock, c.env);
        expect(res.code).toBe(0);
        expect(readFileSync(`${rec}.jobs`, "utf8")).toBe(c.reaches);
        expect(readFileSync(`${rec}.pid`, "utf8")).toBe(String(process.pid));
        expect(res.out).toContain(`cap ${c.reaches === "UNSET" ? "unset" : c.reaches}`);
      },
      SLOW,
    );
  }

  for (const bad of ["0"]) {
    test(
      `DEVD_TEST_RUN_JOBS=${bad} is refused with exit 2 and the setting name; no test runs`,
      async () => {
        const { repo, clock, rec } = await setup(RECORD);
        const res = await verify(repo, clock, { DEVD_TEST_RUN_JOBS: bad });
        expect(res.code).toBe(2);
        expect(res.err).toContain("DEVD_TEST_RUN_JOBS");
        expect(existsSync(`${rec}.jobs`)).toBe(false);
      },
      SLOW,
    );
  }

  test(
    "verify.test_jobs: 0 in the config is refused with exit 2 and the setting name; no test runs",
    async () => {
      const { repo, clock, rec } = await setup(RECORD, { verify: { test_jobs: 0 } });
      const res = await verify(repo, clock);
      expect(res.code).toBe(2);
      expect(res.err).toContain("test_jobs");
      expect(existsSync(`${rec}.jobs`)).toBe(false);
    },
    SLOW,
  );
});

describe("devd verify: the load report", () => {
  test(
    "a pass prints gate-wait and run seconds, the load, the own tree, foreign busy cores and the cap",
    async () => {
      const { repo, clock } = await setup(TIMED, { verify: { test_jobs: 3 } }, true);
      const res = await verify(repo, clock);
      expect(res.code).toBe(0);
      expect(res.out).toContain("gate wait 1 s, run 1 s;");
      expect(res.out).toContain("load average 1.0 at test start, 3.6 at finish");
      expect(res.out).toContain("own tree 2.80 cores");
      expect(res.out).toContain(
        "foreign busy cores 0.40 at admission, 0.80 in the test phase on 4 cores",
      );
      expect(res.out).toContain("cpu pressure avg10 0.50 at start, unavailable at finish");
      expect(res.out).toContain("cap 3");
    },
    SLOW,
  );

  test(
    "a host-loaded exit says what the load was",
    async () => {
      const { repo, clock } = await setup(
        () => `printf '${LOAD_LINES}' > "$DEVD_TEST_LOAD_FILE"; exit 3`,
      );
      const res = await verify(repo, clock);
      expect(res.code).toBe(3);
      expect(res.err).toContain("foreign busy cores 0.40 at admission, 0.80 in the test phase");
    },
    SLOW,
  );

  test(
    "a stored result keeps the figures apart from the duration",
    async () => {
      const { repo, clock, rec } = await setup(TIMED, {}, true);
      const res = await verify(repo, clock);
      expect(res.code).toBe(0);
      const store = Store.open(join(repo.home, ".devd", "devd.db"), clock);
      if (!store.ok) throw new Error(store.error.kind);
      try {
        const stored = store.value.listVerifications().map((r) => VerifyResult.parse(r.result));
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          test_jobs: "unset",
          load: { cores: "4", load_end: "3.6", foreign_test: "0.80" },
        });
        // The command moved the clock by 2.2 s and reported 0.8 s of it as admission wait: that is wait, not run time.
        expect(stored[0]?.gate_wait_ms).toBe(800);
        expect(stored[0]?.run_ms).toBe(RUN_TOTAL_MS - 800);
        // No cap anywhere: the runner got none, and the report says so.
        expect(readFileSync(`${rec}.jobs`, "utf8")).toBe("UNSET");
        expect(res.out).toContain("cap unset");
        // The same run's event holds the gate seconds and the slowest files.
        const events = attemptEvents(repo, clock);
        expect(events).toHaveLength(2);
        expect(events[1]).toMatchObject({
          card: CARD,
          attempt: 2,
          outcome: "passed",
          error_code: null,
          gate_s: 2.2,
          slowest: [
            { file: "a.test.ts", seconds: 1.5 },
            { file: "b.test.ts", seconds: 0.5 },
          ],
        });
        expect(typeof events[1]?.duration_ms).toBe("number");
      } finally {
        store.value.close();
      }
    },
    SLOW,
  );
});

describe("devd verify: the gate figures in the attempt event", () => {
  test(
    "a dirty tree and a test command that writes no load file log no figures",
    async () => {
      const dirty = await setup(() => "exit 0", {}, false, EVENT_COMMAND_MS);
      dirty.repo.writeFix();
      expect((await verify(dirty.repo, dirty.clock, {}, EVENT_GIT_MS)).code).toBe(1);
      expect(attemptEvents(dirty.repo, dirty.clock)[0]).toMatchObject({
        error_code: "dirty-tree",
        gate_s: null,
        slowest: [],
      });
      const bare = await setup(() => "exit 0", {}, false, EVENT_COMMAND_MS);
      expect((await verify(bare.repo, bare.clock, {}, EVENT_GIT_MS)).code).toBe(0);
      expect(attemptEvents(bare.repo, bare.clock)[0]).toMatchObject({ gate_s: null, slowest: [] });
    },
    SLOW,
  );

  test(
    "a load file from an earlier run is not read when the lint command fails",
    async () => {
      const { repo, clock } = await setup(
        () => "exit 0",
        { lint: ["sh", "-c", "exit 1"] },
        false,
        EVENT_COMMAND_MS,
      );
      repo.write(".devd/test-load.tsv", "run_s\t9.9\nslowest\told.test.ts=9.9\n");
      expect((await verify(repo, clock, {}, EVENT_GIT_MS)).code).toBe(1);
      expect(attemptEvents(repo, clock)[0]).toMatchObject({
        error_code: "lint-failed",
        gate_s: null,
        slowest: [],
      });
    },
    SLOW,
  );
});
