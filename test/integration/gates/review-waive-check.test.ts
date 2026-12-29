/**
 * The waiver check runs for real: `sh -c` in the working directory, through the CLI on HQ and
 * from a worker over the fake HQ, and with a deadline of 1 s. The unit tests use a fake exec.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { runWaiveCheck } from "../../../src/cli/review.ts";
import { main } from "../../../src/cli/router.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { childEnv } from "../../helpers/env.ts";
import { depsFor, HqWorld, homeWith, SESSION_ENV } from "../../helpers/hq-world.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = "MOX-1";
const BASE = "b".repeat(40);
const TREE = "c".repeat(40);
const clock = new SupervisedClock(1_000);
const F1 = {
  id: "F1",
  severity: "blocker",
  file: "a.ts",
  line: 1,
  problem: "p",
  fix: "f",
  disposition: "blocking",
};
/** Two listed rounds and a disputed reply: the TL form's other conditions are met. */
const seed = (s: Store) => {
  for (const round of [1, 2]) {
    s.recordReviewVerdict({
      card_id: CARD,
      base_commit: BASE,
      head_tree: TREE,
      round,
      verdict: "FAIL",
      findings: JSON.stringify([F1]),
    });
  }
  s.recordFindingReply({
    card: CARD,
    finding: "F1",
    kind: "disputed",
    ref: null,
    reason: "no",
    expected_row: s.reviewVerdictsForCard(CARD).length,
  });
};
/** A directory whose `src/a.ts` has `bar` on line 3 and no `foo`. */
function workDir() {
  const dir = tempDir();
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "x\ny\nbar\n");
  return dir;
}

/** The check's child gets the controlled PATH, so `grep` and `sleep` do not depend on the host.
 */
const exec: NonNullable<CliDeps["exec"]> = (req, d) =>
  run({ ...req, timeoutMs: req.timeoutMs, env: childEnv(tempDir()) }, d);

async function waive(check: string, cwd: string, world: HqWorld | null, home = homeWith({})) {
  let out = "";
  let err = "";
  const deps = depsFor(
    {
      home,
      clock,
      env: { ...SESSION_ENV, DEVD_ROLE: "tl" },
      ...(world === null ? {} : { transport: world }),
    },
    (t) => {
      out += t;
    },
    (t) => {
      err += t;
    },
  );
  const argv = ["review", "waive", CARD, "F1", "--reason", "r"];
  argv.push("--evidence", "src/a.ts:3 foo", "--check", check);
  const code = await main(argv, { ...deps, cwd, exec });
  return { code, out, err, home };
}

/** One CLI call: the longest chain in a test is one 30 s check deadline. */
describe("the waiver check runs for real", () => {
  const fresh = () => {
    const w = new HqWorld(clock);
    w.store(seed);
    return { w, home: homeWith({ hq: { host: "hq.tail.net", user: "dev", key: "/k" } }) };
  };
  const hq = () => {
    const home = homeWith({});
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    seed(opened.value);
    return { s: opened.value, home };
  };
  const proof = {
    evidence: "src/a.ts:3 foo",
    check_cmd: "grep -n bar src/a.ts",
    check_output: "3:bar\n",
  };

  test("from a worker, a failing check is refused and makes no waiver", async () => {
    const { w, home } = fresh();
    const failed = await waive("exit 1", workDir(), w, home);
    expect(failed.code).toBe(2);
    expect(failed.err).toContain("the check failed");
    w.store((s) => expect(s.eventsOfKind("review.finding-waived")).toEqual([]));
  });

  test("from a worker, grep in the working directory is stored", async () => {
    const { w, home } = fresh();
    expect((await waive("grep -n bar src/a.ts", workDir(), w, home)).code).toBe(0);
    w.store((s) => {
      expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
      expect(s.findingWaiversForCard(CARD)).toMatchObject([{ ...proof, recheck: "kept" }]);
    });
  });

  test("on HQ, a failing check makes no waiver", async () => {
    const { s, home } = hq();
    expect((await waive("exit 1", workDir(), null, home)).code).toBe(2);
    expect(s.eventsOfKind("review.finding-waived")).toEqual([]);
    s.close();
  });

  test("on HQ, grep stores its output", async () => {
    const { s, home } = hq();
    expect((await waive("grep -n bar src/a.ts", workDir(), null, home)).code).toBe(0);
    expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
    expect(s.findingWaiversForCard(CARD)).toMatchObject([proof]);
    s.close();
  });

  test("a check over its deadline has no exit code", async () => {
    const res = await runWaiveCheck(
      // hygiene-allow real-deadline: the 1 s deadline below kills the child
      "sleep 5",
      { clock, cwd: workDir(), exec },
      new MemoryLogger(clock),
      1000,
    );
    expect(res).toEqual({ check_output: "", check_exit: null });
  });
});
