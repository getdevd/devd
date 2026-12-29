/**
 * `devd review waive`: the lead or the owner waives one blocking finding; when that clears
 * the latest FAIL the review for its key passes. Run on HQ, and from a worker against the
 * fake HQ. No git and no reviewer: the rows are seeded in the store.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { type NewReviewVerdict, Store } from "../../../src/core/store.ts";
import { capOf } from "../../../src/gates/review/gate.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { depsFor, HqWorld, homeWith, SESSION_ENV, workerCall } from "../../helpers/hq-world.ts";

const CARD = "MOX-1";
/** The directory the checks run in; the fake `exec` below reads no file. */
const WORK = "/work";
/** The requests the fake `exec` got. */
const execs: RunRequest[] = [];
/**
 * A stand-in for `sh -c`: `grep -n bar src/a.ts` finds `bar` on line 3, `exit N` ends with N,
 * and `sleep N` is a timeout when N seconds is over the request's deadline. Unit tests may
 * not start a process.
 */
const answer = (req: RunRequest) => {
  execs.push(req);
  const cmd = req.args?.[1] ?? "";
  const code = /^exit (\d+)$/.exec(cmd)?.[1];
  const nap = Number(/^sleep (\d+)$/.exec(cmd)?.[1] ?? 0);
  if (nap * 1000 > req.timeoutMs) {
    return ok({ ...ranOk(0), exitCode: null, signal: "SIGKILL", timedOut: true });
  }
  if (cmd === "bigoutput") return ran(0, "a".repeat(5000));
  if (cmd === "nosuchcmd") return ran(127, "", "sh: nosuchcmd: not found\n");
  if (cmd === "spawnthrows") throw new Error("spawn exploded");
  if (code !== undefined) return ran(Number(code));
  return cmd === "grep -n bar src/a.ts" ? ran(0, "3:bar\n") : ran(0, "");
};
const ranOk = (code: number) => ran(code).value;
/** Not async: `spawnthrows` throws before any promise exists. */
const fakeExec: NonNullable<CliDeps["exec"]> = (req) => Promise.resolve(answer(req));
/** Runs the real entry point with the check directory as the working directory. */
async function run(argv: readonly string[], at: Parameters<typeof depsFor>[0]) {
  let out = "";
  let err = "";
  const deps = depsFor(
    at,
    (t) => {
      out += t;
    },
    (t) => {
      err += t;
    },
  );
  const code = await main(argv, { ...deps, cwd: WORK, exec: fakeExec });
  return { code, out, err };
}
const BASE = "b".repeat(40);
const TREE = "c".repeat(40);
const clock = new FakeClock(1_000);
const finding = (id: string, severity: string) => ({
  id,
  severity,
  file: "a.ts",
  line: 1,
  problem: "p",
  fix: "f",
  disposition: "blocking",
});
const FINDINGS = [finding("F1", "blocker"), finding("F2", "blocker"), finding("F3", "minor")];
const fail = (round: number): NewReviewVerdict => ({
  card_id: CARD,
  base_commit: BASE,
  head_tree: TREE,
  round,
  verdict: "FAIL",
  findings: JSON.stringify(FINDINGS),
});
/** A card whose nine fix rounds are used and whose latest row is a FAIL. */
const seed = (s: Store) => {
  for (let round = 1; round <= 9; round++) s.recordReviewVerdict(fail(round));
  // The TL form needs a disputed reply on the finding.
  for (const id of ["F1", "F2", "F3"]) {
    s.recordFindingReply({
      card: CARD,
      finding: id,
      kind: "disputed",
      ref: null,
      reason: "no",
      expected_row: s.reviewVerdictsForCard(CARD).length,
    });
  }
};
/** The flags a TL or EM session gives; the check finds no `foo`, so it disproves the finding. */
const PROOF = ["--evidence", "src/a.ts:3 foo", "--check", "grep -n bar src/a.ts"];
const sessionRole = (env: Record<string, string>) =>
  env.DEVD_SESSION_ID !== undefined && (env.DEVD_ROLE === "tl" || env.DEVD_ROLE === "em");
function open(home: string) {
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}
function withHome<T>(home: string, body: (s: Store) => T): T {
  const s = open(home);
  try {
    return body(s);
  } finally {
    s.close();
  }
}
const at = (home: string, env: Record<string, string> = {}) => ({ home, clock, env });
const waive = (home: string, id: string, reason: string, env: Record<string, string> = {}) =>
  run(
    ["review", "waive", CARD, id, "--reason", reason, ...(sessionRole(env) ? PROOF : [])],
    at(home, env),
  );

function hqHome() {
  const home = homeWith({});
  withHome(home, seed);
  return home;
}

describe("devd review waive refusals", () => {
  const cases: [string, string, string, Record<string, string>, string][] = [
    [
      "an Engineer session",
      "F1",
      "ok",
      { DEVD_ROLE: "engineer", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" },
      "refused review-waive: an Engineer cannot waive a finding; ask the TL\n",
    ],
    [
      "an id the card does not have",
      "F9",
      "ok",
      {},
      `refused review-waive: ${CARD} has no blocking finding F9; blocking: F1, F2, F3\n`,
    ],
    ["a blank reason", "F1", "", {}, "refused review-waive: the reason is blank\n"],
    [
      "a reason of 501 characters",
      "F1",
      "x".repeat(501),
      {},
      "refused review-waive: the reason is longer than 500 characters\n",
    ],
  ];
  for (const [name, id, reason, env, text] of cases) {
    test(`${name} exits 2 with its reason and writes nothing`, async () => {
      const home = hqHome();
      const res = await waive(home, id, reason, env);
      expect(res.code).toBe(2);
      expect(res.err).toBe(text);
      withHome(home, (s) => {
        expect(s.findingWaiversForCard(CARD)).toEqual([]);
        expect(s.eventsOfKind("review.finding-waived")).toEqual([]);
      });
    });
  }

  test("an id whose latest instance is decided, and an id already waived, are refused", async () => {
    const home = hqHome();
    withHome(home, (s) =>
      s.recordReviewVerdict({
        ...fail(4),
        findings: JSON.stringify([{ ...finding("F1", "major"), disposition: "decided" }]),
      }),
    );
    const decided = await waive(home, "F1", "ok");
    expect(decided.code).toBe(2);
    expect(decided.err).toContain("no blocking finding F1");
    const home2 = hqHome();
    expect((await waive(home2, "F3", "ok")).code).toBe(0);
    const again = await waive(home2, "F3", "ok");
    expect(again.code).toBe(2);
    expect(again.err).toContain("already waived");
    expect(withHome(home2, (s) => s.findingWaiversForCard(CARD))).toHaveLength(1);
  });

  const roles: [string, string][] = [
    ["tl", "tl"],
    ["", "owner"],
    ["em", "em"],
  ];
  for (const [role, by] of roles) {
    test(`role "${role}" waives and the row says ${by}`, async () => {
      const home = hqHome();
      const res = await waive(
        home,
        "F1",
        "ok",
        role === ""
          ? {}
          : { DEVD_ROLE: role, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" },
      );
      expect(res.code).toBe(0);
      expect(res.out).toBe(`waived F1 on ${CARD}\n`);
      withHome(home, (s) => {
        // A TL or EM waiver counts only once the re-check keeps it.
        if (role !== "") expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
        expect(s.findingWaiversForCard(CARD).map((w) => w.by)).toEqual([by]);
        expect(s.eventsOfKind("review.finding-waived")).toHaveLength(1);
      });
    });
  }
});

describe("who may waive a finding", () => {
  const allowed: [string, Record<string, string>][] = [
    ["an EM", { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" }],
    ["a TL", { DEVD_ROLE: "tl", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" }],
    ["the owner", {}],
    ...["engineer", "tl", "em", "wizard"].map((r): [string, Record<string, string>] => [
      `the owner with DEVD_ROLE ${r}`,
      { DEVD_ROLE: r },
    ]),
  ];
  for (const [name, env] of allowed) {
    test(`${name} waives and a waiver row and event are written`, async () => {
      const home = hqHome();
      expect((await waive(home, "F1", "ok", env)).code).toBe(0);
      withHome(home, (s) => {
        if (sessionRole(env)) expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
        expect(s.findingWaiversForCard(CARD)).toHaveLength(1);
        expect(s.eventsOfKind("review.finding-waived")).toHaveLength(1);
      });
    });
  }
  const refused: [string, Record<string, string>, string][] = [
    [
      "an Engineer",
      { DEVD_ROLE: "engineer", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" },
      "an Engineer cannot waive",
    ],
    [
      "an unknown role",
      { DEVD_ROLE: "wizard", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" },
      "a session with role wizard cannot waive",
    ],
    [
      "a session with no role",
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" },
      "a session with no role cannot waive",
    ],
  ];
  for (const [name, env, text] of refused) {
    test(`${name} is refused and nothing is written`, async () => {
      const home = hqHome();
      const res = await waive(home, "F1", "ok", env);
      expect(res.code).toBe(2);
      expect(res.err).toContain(`refused review-waive: ${text}`);
      withHome(home, (s) => {
        expect(s.findingWaiversForCard(CARD)).toEqual([]);
        expect(s.eventsOfKind("review.finding-waived")).toEqual([]);
      });
    });
  }
});

describe("the stuck card at its cap", () => {
  test("the last waiver passes the review for that key and uses no round", async () => {
    const home = hqHome();
    // The normal budget is used up, so a review of this key is refused with cap-reached.
    withHome(home, (s) => {
      const b = s.reviewBudget(CARD);
      expect(b.rounds_used).toBe(capOf("normal", b));
    });
    const first = await waive(home, "F1", "ruled", { DEVD_ROLE: "tl" });
    expect(first.out).toBe(`waived F1 on ${CARD}\n`);
    const second = await waive(home, "F2", "ruled", { DEVD_ROLE: "tl" });
    expect(second.out).toBe(
      `waived F2 on ${CARD}\nthe review for base ${BASE.slice(0, 8)} and tree ${TREE.slice(0, 8)} now passes\n`,
    );
    withHome(home, (s) => {
      expect(s.reviewPassed(CARD, BASE, TREE)).toBe(true);
      expect(s.reviewBudget(CARD).rounds_used).toBe(9);
      expect(s.reviewVerdictsForCard(CARD)).toHaveLength(9);
      const row = s.latestReviewVerdict(CARD, BASE, TREE);
      expect(row?.verdict).toBe("PASS");
      const states = JSON.parse(row?.findings ?? "[]").map(
        (f: { id: string; disposition: string }) => `${f.id}:${f.disposition}`,
      );
      expect(states).toEqual(["F1:waived", "F2:waived", "F3:blocking"]);
      expect(s.eventsOfKind("review.waived-pass")).toHaveLength(1);
    });
  });
});

/** Every stored review row, carried PASS rows included. */
function rowCounts(home: string) {
  const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
  try {
    const count = (extra: string) =>
      db
        .query<{ n: number }, [string]>(
          `SELECT COUNT(*) AS n FROM review_verdicts WHERE card_id = ?${extra}`,
        )
        .get(CARD)?.n;
    return { pass: count(" AND verdict = 'PASS'"), all: count("") };
  } finally {
    db.close();
  }
}

describe("atomicity", () => {
  test("a failing PASS insert leaves nothing, and the retry then lands once", () => {
    const home = hqHome();
    withHome(home, (s) => {
      expect(s.waiveFinding).toBeDefined();
      s.waiveFinding(input("F1"));
    });
    const db = new Database(join(home, ".devd", "devd.db"));
    db.run(`CREATE TRIGGER boom BEFORE INSERT ON review_verdicts
      WHEN NEW.carried_from_tree IS NOT NULL BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    withHome(home, (s) => {
      expect(() => s.waiveFinding(input("F2"))).toThrow("boom");
      expect(s.findingWaiversForCard(CARD).map((w) => w.finding_id)).toEqual(["F1"]);
      expect(s.eventsOfKind("review.finding-waived")).toHaveLength(1);
      expect(s.eventsOfKind("review.waived-pass")).toHaveLength(0);
      expect(s.reviewVerdictsForCard(CARD)).toHaveLength(9);
      expect(s.reviewPassed(CARD, BASE, TREE)).toBe(false);
    });
    expect(rowCounts(home)).toEqual({ pass: 0, all: 9 });
    db.run("DROP TRIGGER boom");
    db.close();
    withHome(home, (s) => {
      expect(s.waiveFinding(input("F2"))).toMatchObject({ kind: "waived" });
      expect(s.findingWaiversForCard(CARD)).toHaveLength(2);
      expect(s.eventsOfKind("review.finding-waived")).toHaveLength(2);
      expect(s.eventsOfKind("review.waived-pass")).toHaveLength(1);
      expect(s.reviewPassed(CARD, BASE, TREE)).toBe(true);
      expect(s.reviewVerdictsForCard(CARD)).toHaveLength(9);
      const again = s.waiveFinding(input("F2"));
      expect(again).toMatchObject({
        kind: "refused",
        why: expect.stringContaining("already waived"),
      });
      expect(s.findingWaiversForCard(CARD)).toHaveLength(2);
      expect(s.eventsOfKind("review.finding-waived")).toHaveLength(2);
      expect(s.eventsOfKind("review.waived-pass")).toHaveLength(1);
      expect(s.reviewVerdictsForCard(CARD)).toHaveLength(9);
    });
    expect(rowCounts(home)).toEqual({ pass: 1, all: 10 });
  });
});

const input = (finding: string) => ({
  card: CARD,
  finding,
  reason: "ruled",
  caller_role: "tl",
  session_id: null,
});

describe("from a worker", () => {
  const TL = { ...SESSION_ENV, DEVD_ROLE: "tl" };
  function world() {
    const w = new HqWorld(clock);
    w.store(seed);
    const home = homeWith({ hq: { host: "hq.tail.net", user: "dev", key: "/keys/id" } });
    const worker = (argv: string[], env: Record<string, string>) =>
      run(argv, { home, clock, env, transport: w });
    return { w, home, worker };
  }

  test("a TL waiver lands whole on HQ and leaves the worker's store alone", async () => {
    const { w, home, worker } = world();
    const args = (id: string) => ["review", "waive", CARD, id, "--reason", "ruled", ...PROOF];
    expect((await worker(args("F1"), TL)).code).toBe(0);
    expect((await worker(args("F2"), TL)).code).toBe(0);
    w.store((s) => {
      expect(s.findingWaiversForCard(CARD)).toEqual([]);
      expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
      expect(s.recheckWaiver(CARD, "F2", true)).toMatchObject({ kind: "rechecked" });
      expect(s.findingWaiversForCard(CARD)).toHaveLength(2);
      expect(s.eventsOfKind("review.finding-waived")).toHaveLength(2);
      expect(s.eventsOfKind("review.waived-pass")).toHaveLength(1);
      expect(s.reviewPassed(CARD, BASE, TREE)).toBe(true);
      expect(s.reviewBudget(CARD).rounds_used).toBe(9);
    });
    withHome(home, (s) => {
      expect(s.findingWaiversForCard(CARD)).toEqual([]);
      expect(s.eventsOfKind("review.finding-waived")).toEqual([]);
      expect(s.reviewVerdictsForCard(CARD)).toEqual([]);
    });
  });

  test("HQ refuses the Engineer role even when the worker-side check is skipped", async () => {
    const { w } = world();
    const ledgerMod = await import("../../../src/cli/hq-review-ledger.ts");
    const ledger = ledgerMod.hqReviewLedger(workerCall(w), clock);
    expect(ledger.waiveFinding).toBeDefined();
    const res = await ledger.waiveFinding({
      ...input("F1"),
      caller_role: "engineer",
      session_id: "s1",
    });
    expect(res.kind).toBe("refused");
    w.store((s) => expect(s.findingWaiversForCard(CARD)).toEqual([]));
  });
});

describe("a TL waiver with a disproof", () => {
  const TLENV = { DEVD_ROLE: "tl", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" };
  const proof = (check: string, evidence = "src/a.ts:3 foo") => [
    "--evidence",
    evidence,
    "--check",
    check,
  ];
  const call = (home: string, extra: string[]) =>
    run(["review", "waive", CARD, "F1", "--reason", "r", ...extra], at(home, TLENV));
  const rows = (home: string) =>
    new Database(join(home, ".devd", "devd.db"), { readonly: true })
      .query("SELECT * FROM finding_waivers")
      .all();

  test("a passing check stores the output and the waiver is pending", async () => {
    const home = hqHome();
    const res = await call(home, proof("grep -n bar src/a.ts"));
    expect(res.code).toBe(0);
    expect(rows(home)).toMatchObject([
      {
        evidence: "src/a.ts:3 foo",
        check_cmd: "grep -n bar src/a.ts",
        check_output: "3:bar\n",
        recheck: "pending",
      },
    ]);
    withHome(home, (s) => expect(s.reviewPassed(CARD, BASE, TREE)).toBe(false));
  });

  test("a failing check exits 2 and makes no waiver", async () => {
    const home = hqHome();
    const res = await call(home, proof("exit 1"));
    expect(res.code).toBe(2);
    expect(res.err).toContain("the check failed");
    expect(rows(home)).toEqual([]);
  });

  test("a check over 30 s is a timeout and makes no waiver", async () => {
    const home = hqHome();
    // hygiene-allow real-deadline: the fake exec reads the number; nothing waits
    const res = await call(home, proof("sleep 40"));
    // hygiene-allow real-deadline: the fake exec reads the deadline; nothing waits
    expect(execs.at(-1)).toMatchObject({ cmd: "/bin/sh", cwd: WORK, timeoutMs: 30_000 });
    expect(res.code).toBe(2);
    expect(res.err).toContain("the check failed");
    expect(rows(home)).toEqual([]);
  });

  test("a call without --evidence exits 2", async () => {
    const home = hqHome();
    const res = await call(home, ["--check", "true"]);
    expect(res.code).toBe(2);
    expect(rows(home)).toEqual([]);
  });

  test("the same call from a worker over the fake HQ behaves the same", async () => {
    const w = new HqWorld(clock);
    w.store(seed);
    const home = homeWith({ hq: { host: "hq.tail.net", user: "dev", key: "/keys/id" } });
    const worker = (extra: string[]) =>
      run(["review", "waive", CARD, "F1", "--reason", "r", ...extra], {
        home,
        clock,
        env: { ...SESSION_ENV, DEVD_ROLE: "tl" },
        transport: w,
      });
    expect((await worker(proof("exit 1"))).code).toBe(2);
    expect((await worker(["--check", "true"])).code).toBe(2);
    w.store((s) => expect(s.eventsOfKind("review.finding-waived")).toEqual([]));
    // hygiene-allow real-deadline: the fake exec reads the number; nothing waits
    expect((await worker(proof("sleep 40"))).code).toBe(2);
    w.store((s) => expect(s.eventsOfKind("review.finding-waived")).toEqual([]));
    expect((await worker(proof("grep -n bar src/a.ts"))).code).toBe(0);
    w.store((s) => {
      expect(s.eventsOfKind("review.finding-waived").map((e) => e.data)).toMatchObject([
        { evidence: "src/a.ts:3 foo", recheck: "pending" },
      ]);
      expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
      expect(s.findingWaiversForCard(CARD)).toMatchObject([
        { check_cmd: "grep -n bar src/a.ts", check_output: "3:bar\n", recheck: "kept" },
      ]);
    });
  });
});

describe("the check timeout", () => {
  test("a check over the given timeout has no exit code", async () => {
    const mod = await import("../../../src/cli/review.ts");
    expect(mod.runWaiveCheck).toBeDefined();
    const res = await mod.runWaiveCheck(
      // hygiene-allow real-deadline: the fake exec reads the number; nothing waits
      "sleep 5",
      { clock, cwd: WORK, exec: fakeExec },
      new MemoryLogger(clock),
      1000,
    );
    expect(res).toEqual({ check_output: "", check_exit: null });
  });
});

describe("the check output and the exec errors", () => {
  const TLENV = { DEVD_ROLE: "tl", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s1" };
  const via = async (check: string) => {
    const mod = await import("../../../src/cli/review.ts");
    expect(mod.runWaiveCheck).toBeDefined();
    return mod.runWaiveCheck(check, { clock, cwd: WORK, exec: fakeExec }, new MemoryLogger(clock));
  };

  test("a 5000 character output is cut to 4000 characters", async () => {
    const res = await via("bigoutput");
    expect(res.check_exit).toBe(0);
    expect(res.check_output).toBe("a".repeat(4000));
  });

  test("a waiver run with a 5000 character output stores exactly 4000 characters", async () => {
    const home = hqHome();
    const args = ["--evidence", "src/a.ts:3 foo", "--check", "bigoutput"];
    const waived = await run(
      ["review", "waive", CARD, "F1", "--reason", "r", ...args],
      at(home, TLENV),
    );
    expect(waived.code).toBe(0);
    withHome(home, (s) => {
      expect(s.recheckWaiver(CARD, "F1", true).kind).toBe("rechecked");
      expect(s.findingWaiversForCard(CARD).map((w) => w.check_output)).toEqual(["a".repeat(4000)]);
    });
  });

  test("an exec that throws gives no exit code", async () => {
    const res = await via("spawnthrows").catch((e: unknown) => ({ threw: String(e) }));
    expect(res).toEqual({ check_output: "", check_exit: null });
  });

  for (const check of ["nosuchcmd", "spawnthrows"]) {
    test(`the check ${check} is refused and makes no waiver`, async () => {
      const home = hqHome();
      const args = ["--evidence", "src/a.ts:3 foo", "--check", check];
      const res = await run(
        ["review", "waive", CARD, "F1", "--reason", "r", ...args],
        at(home, TLENV),
      ).catch((e: unknown) => ({ code: -1, out: "", err: String(e) }));
      expect(res.code).toBe(2);
      expect(res.err).toContain("the check failed");
      withHome(home, (s) => {
        expect(s.findingWaiversForCard(CARD)).toEqual([]);
        expect(s.eventsOfKind("review.finding-waived")).toEqual([]);
      });
    });
  }
});
