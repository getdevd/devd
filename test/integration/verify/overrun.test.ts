import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type FollowupRow, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { readOverruns } from "../../../src/verify/overrun.ts";
import { FIX_COMMAND, SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir, withoutLiveOutputLine } from "../../helpers/tmp.ts";
import { bothStages } from "../../helpers/two-stage.ts";

const CARD = "MOX-1";
const CONN = "main";
const SLOW = 60_000;
const START = 1_000_000;
const TWO_LINES = "unit-tier\\t120\\t100\\nintegration-tier\\t160\\t150\\n";
const WRITE_TWO = `printf '${TWO_LINES}' > "$DEVD_TEST_OVERRUN_FILE"`;

function openStore(repo: SandboxRepo, clock: SupervisedClock): Store {
  const store = Store.open(join(repo.home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  return store.value;
}

/** Runs `fn` on the repo's store, which holds the text of the card for CONN. */
function withStore<T>(repo: SandboxRepo, clock: SupervisedClock, fn: (s: Store) => T): T {
  const store = openStore(repo, clock);
  try {
    store.saveCardText({
      card_id: LinearId.parse(CARD),
      connection: CONN,
      title: "t",
      description: "d",
      saved_at: 0,
    });
    return fn(store);
  } finally {
    store.close();
  }
}

function followups(repo: SandboxRepo, clock: SupervisedClock, connection = CONN): FollowupRow[] {
  return withStore(repo, clock, (s) => s.listFollowups({ connection }));
}

async function setup(testScript: string): Promise<{ repo: SandboxRepo; clock: SupervisedClock }> {
  const repo = await SandboxRepo.create();
  repo.config({ test: ["sh", "-c", testScript] });
  const clock = new SupervisedClock(START);
  withStore(repo, clock, () => {});
  return { repo, clock };
}

async function verify(
  repo: SandboxRepo,
  clock: SupervisedClock,
  check?: string,
  extraEnv: Record<string, string> = {},
) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { ...repo.env(), ...extraEnv },
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += withoutLiveOutputLine(t);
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
  };
  const path = check ?? repo.check({ no_behaviour: "a refactor" });
  const code = await bothStages(["verify", "--card", CARD, "--check", path], deps);
  return { code, out, err };
}

const NOTICE =
  "devd verify: tests over target: unit-tier took 120 s, target 100 s; integration-tier took 160 s, target 150 s\n";
const PREFIX = "devd verify: tests over target:";

describe("devd verify: the test-time overrun notice", () => {
  test(
    "a passing verify with two overrun lines prints one notice and adds no follow-up",
    async () => {
      const { repo, clock } = await setup(WRITE_TWO);
      withStore(repo, clock, (s) => s.addFollowup(CONN, CARD, "keep me"));
      const before = followups(repo, clock);
      const res = await verify(repo, clock);
      expect(res.code).toBe(0);
      expect(followups(repo, clock)).toEqual(before);
      expect(before).toHaveLength(1);
      expect(res.err).toBe(NOTICE);
      expect(res.out).not.toContain("follow-up");
    },
    SLOW,
  );

  test(
    "an empty overrun file, and no file, print no notice, also after a run that printed one",
    async () => {
      for (const script of ['printf "" > "$DEVD_TEST_OVERRUN_FILE"', "exit 0"]) {
        const { repo, clock } = await setup(WRITE_TWO);
        expect((await verify(repo, clock)).err).toBe(NOTICE);
        repo.config({ test: ["sh", "-c", script] });
        const res = await verify(repo, clock);
        expect(res.code).toBe(0);
        expect(res.err).not.toContain(PREFIX);
        expect(res.out).not.toContain("follow-up");
        expect(followups(repo, clock)).toHaveLength(0);
      }
    },
    SLOW * 2,
  );

  test(
    "lines left in the file before the run do not count",
    async () => {
      const { repo, clock } = await setup("exit 0");
      repo.write(".devd/test-overrun.tsv", "unit-tier\t120\t100\n");
      const res = await verify(repo, clock);
      expect(res.code).toBe(0);
      expect(res.err).not.toContain(PREFIX);
    },
    SLOW,
  );

  test(
    "a failed verify prints no notice and leaves the follow-ups as they were",
    async () => {
      const failing = await setup(`${WRITE_TWO}; exit 1`);
      withStore(failing.repo, failing.clock, (s) => s.addFollowup(CONN, CARD, "keep me"));
      const before = followups(failing.repo, failing.clock);
      const res = await verify(failing.repo, failing.clock);
      expect(res.code).toBe(1);
      expect(res.err).not.toContain(PREFIX);
      expect(followups(failing.repo, failing.clock)).toEqual(before);

      const lint = await setup(WRITE_TWO);
      lint.repo.config({ lint: ["sh", "-c", "exit 1"], test: ["sh", "-c", WRITE_TWO] });
      const lres = await verify(lint.repo, lint.clock);
      expect(lres.code).toBe(1);
      expect(lres.err).not.toContain(PREFIX);

      const fix = await setup(WRITE_TWO);
      fix.repo.config({ test: ["sh", "-c", WRITE_TWO] });
      // The candidate holds no new test, so each test passes on the base and the fix check fails.
      fix.repo.write("note.txt", "no fix\n");
      await fix.repo.commitAll("a change with no fix");
      const check = fix.repo.check({
        fix_check: { command: FIX_COMMAND, test_files: ["test/math.test.ts"] },
      });
      const fres = await verify(fix.repo, fix.clock, check);
      expect(fres.code).toBe(1);
      expect(fres.err).not.toContain(PREFIX);
      expect(followups(fix.repo, fix.clock)).toHaveLength(0);
    },
    SLOW * 2,
  );

  test(
    "only the repo's test command sees DEVD_TEST_OVERRUN_FILE",
    async () => {
      const repo = await SandboxRepo.create();
      const clock = new SupervisedClock(START);
      const seen = (name: string) => join(repo.scratch, name);
      const record = (name: string) =>
        `printf %s "\${DEVD_TEST_OVERRUN_FILE-unset}" > '${seen(name)}'`;
      repo.config({
        lint: ["sh", "-c", record("lint")],
        test: ["sh", "-c", record("test")],
      });
      await repo.commitFix();
      const fix = {
        command: ["sh", "-c", `${record("fix")}; exec "$0" "$@"`, ...FIX_COMMAND],
        test_files: ["test/math.test.ts"],
      };
      const res = await verify(repo, clock, repo.check({ fix_check: fix }), {
        DEVD_TEST_OVERRUN_FILE: "/inherited/path",
      });
      expect(res.err).toBe("");
      expect(res.code).toBe(0);
      expect(readFileSync(seen("lint"), "utf8")).toBe("unset");
      expect(readFileSync(seen("test"), "utf8")).toBe(join(repo.dir, ".devd", "test-overrun.tsv"));
      expect(readFileSync(seen("fix"), "utf8")).toBe("unset");
      expect(existsSync(seen("fix"))).toBe(true);
    },
    SLOW * 2,
  );
});

describe("readOverruns", () => {
  test("reads the line the test gate writes for an integration file past its budget", () => {
    const file = join(tempDir(), "overruns");
    writeFileSync(file, "test/integration/c.test.ts\t60.0\t10.0\ntotal\t160.0\t150\n");
    expect(readOverruns(file)).toEqual([
      { name: "test/integration/c.test.ts", seconds: "60.0", budget: "10.0" },
      { name: "total", seconds: "160.0", budget: "150" },
    ]);
  });
});
