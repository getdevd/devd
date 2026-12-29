/**
 * `devd review` settles each pending TL waiver of the card before it reports: a waiver is kept
 * only when its stored check exits 0 and its output lacks the quoted evidence. The card has its
 * review rounds used. The settle step runs first; the change read is a fake that fails at
 * once, so no git and no reviewer run.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { reviewCommand } from "../../../src/cli/review.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { type NewReviewVerdict, Store } from "../../../src/core/store.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { depsFor, HqWorld, homeWith, SESSION_ENV } from "../../helpers/hq-world.ts";

const CARD = "MOX-1";
const BASE = "b".repeat(40);
const TREE = "c".repeat(40);
const clock = new FakeClock(1_000);
const STATES = { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" };
const CONFIG = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states: STATES },
  },
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};
const finding = (id: string, severity = "blocker", disposition = "blocking") => ({
  id,
  severity,
  file: "a.ts",
  line: 1,
  problem: "p",
  fix: "f",
  disposition,
});
const fail = (round: number, findings: object[]): NewReviewVerdict => ({
  card_id: CARD,
  base_commit: BASE,
  head_tree: TREE,
  round,
  verdict: "FAIL",
  findings: JSON.stringify(findings),
});
/** Each stored check is a word: `ok` exits 0 with no quote, `quoted` prints it, `bad` exits 1. */
const OUTPUT: Record<string, ReturnType<typeof ran>> = {
  ok: ran(0, "nothing here\n"),
  quoted: ran(0, "3:foo\n"),
  late: ran(0, `${"a".repeat(5000)}3:foo\n`),
  bad: ran(1, "nothing here\n"),
};
const execs: string[] = [];
const exec: NonNullable<CliDeps["exec"]> = (req) => {
  const cmd = req.args?.[1] ?? "";
  execs.push(cmd);
  return Promise.resolve(OUTPUT[cmd] ?? ran(2));
};

/** A card with three used rounds, the given findings in the latest FAIL, and a disputed reply each. */
function world(
  findings: object[],
  waivers: [string, string][],
  older: object[] = findings,
  later: object[] | null = null,
) {
  const home = homeWith(CONFIG);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const s = opened.value;
  fill(s, findings, waivers, older, later);
  return { home, s };
}
function fill(
  s: Store,
  findings: object[],
  waivers: [string, string][],
  older: object[],
  later: object[] | null,
) {
  s.recordReviewVerdict(fail(1, older));
  s.recordReviewVerdict(fail(2, older));
  s.recordReviewVerdict(fail(3, findings));
  const ids = new Set(
    [...older, ...findings].flatMap((f) =>
      f instanceof Object && "id" in f ? [String(f.id)] : [],
    ),
  );
  for (const id of ids) {
    s.recordFindingReply({
      card: CARD,
      finding: id,
      kind: "disputed",
      ref: null,
      reason: "no",
      expected_row: s.reviewVerdictsForCard(CARD).length,
    });
  }
  for (const [id, check] of waivers) {
    const res = s.waiveFinding({
      card: CARD,
      finding: id,
      reason: "r",
      caller_role: "tl",
      session_id: "s1",
      evidence: "src/a.ts:3 foo",
      check_cmd: check,
      check_output: "",
      check_exit: 0,
    });
    expect(res.kind).toBe("waived");
  }
  if (later !== null) s.recordReviewVerdict(fail(4, later));
}
async function review(home: string, world: HqWorld | null = null) {
  const deps = depsFor(
    {
      home,
      clock,
      env: world === null ? { K1: "key" } : { ...SESSION_ENV, K1: "key" },
      ...(world === null ? {} : { transport: world }),
    },
    () => {},
    () => {},
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const reviewer = new FakeReviewer(() =>
    err({ kind: "process-failed", detail: "none", usage: null }),
  );
  // No git process runs: the change read fails at once, after the settle step.
  const readChange: CliDeps["readChange"] = () => Promise.resolve(err({ kind: "empty" }));
  const all = {
    ...deps,
    readChange,
    tracker: factory,
    reviewer: reviewer.factory(),
    cwd: "/work",
    exec,
  };
  return reviewCommand(["--card", CARD, "--project", "p1"], all);
}
/** The waived PASS rows, read from the table: a PASS row that carries its own tree. */
const passes = (home: string) => {
  const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
  try {
    return db
      .query("SELECT id FROM review_verdicts WHERE card_id = ? AND verdict = 'PASS'")
      .all(CARD);
  } finally {
    db.close();
  }
};
const rechecks = (s: Store) => s.eventsOfKind("review.waiver-rechecked");

describe("devd review settles pending waivers", () => {
  test("a passing check keeps the waiver and adds one waived PASS row", async () => {
    const { home, s } = world([finding("F1")], [["F1", "ok"]]);
    expect(s.findingWaiversForCard(CARD)).toEqual([]);
    expect(s.eventsOfKind("review.finding-waived")).toMatchObject([
      { data: { recheck: "pending" } },
    ]);
    expect(passes(home)).toHaveLength(0);
    await review(home);
    expect(s.findingWaiversForCard(CARD)).toMatchObject([{ finding_id: "F1", recheck: "kept" }]);
    expect(passes(home)).toHaveLength(1);
    expect(rechecks(s)).toHaveLength(1);
    s.close();
  });

  test("quoted text in the output removes the waiver", async () => {
    const { home, s } = world([finding("F1")], [["F1", "quoted"]]);
    await review(home);
    expect(s.findingWaiversForCard(CARD)).toEqual([]);
    expect(rechecks(s)).toMatchObject([{ data: { kept: false } }]);
    expect(passes(home)).toHaveLength(0);
    s.close();
  });

  test("quoted text after the stored output limit still removes the waiver", async () => {
    const { home, s } = world([finding("F1")], [["F1", "late"]]);
    await review(home);
    expect(rechecks(s)).toMatchObject([{ data: { kept: false } }]);
    expect(passes(home)).toHaveLength(0);
    s.close();
  });

  test("a non-zero exit removes the waiver", async () => {
    const { home, s } = world([finding("F1")], [["F1", "bad"]]);
    await review(home);
    expect(s.findingWaiversForCard(CARD)).toEqual([]);
    expect(rechecks(s)).toMatchObject([{ data: { kept: false } }]);
    expect(passes(home)).toHaveLength(0);
    s.close();
  });

  test("one finding without a waiver gives no PASS row", async () => {
    const { home, s } = world([finding("F1"), finding("F2")], [["F1", "ok"]]);
    await review(home);
    expect(s.findingWaiversForCard(CARD)).toHaveLength(1);
    expect(passes(home)).toHaveLength(0);
    s.close();
  });

  test("a kept waiver of an old finding id does not cover a new finding", async () => {
    const { home, s } = world([finding("F1")], [["F1", "ok"]], [finding("F1")], [finding("F3")]);
    await review(home);
    expect(s.findingWaiversForCard(CARD)).toMatchObject([{ finding_id: "F1" }]);
    expect(passes(home)).toHaveLength(0);
    s.close();
  });

  test("all findings covered by kept waivers add the PASS row once", async () => {
    const { home, s } = world(
      [finding("F1"), finding("F2")],
      [
        ["F1", "ok"],
        ["F2", "ok"],
      ],
    );
    await review(home);
    expect(passes(home)).toHaveLength(1);
    expect(rechecks(s)).toHaveLength(2);
    s.close();
  });

  test("a second run does not re-run a settled waiver or add rows", async () => {
    const { home, s } = world(
      [finding("F1"), finding("F2")],
      [
        ["F1", "ok"],
        ["F2", "ok"],
      ],
    );
    await review(home);
    const ran1 = execs.length;
    expect(passes(home)).toHaveLength(1);
    await review(home);
    expect(execs).toHaveLength(ran1);
    expect(rechecks(s)).toHaveLength(2);
    expect(passes(home)).toHaveLength(1);
    s.close();
  });

  test("a second run leaves a removed waiver removed", async () => {
    const { home, s } = world([finding("F1")], [["F1", "quoted"]]);
    await review(home);
    const ran1 = execs.length;
    await review(home);
    expect(execs).toHaveLength(ran1);
    expect(rechecks(s)).toHaveLength(1);
    expect(passes(home)).toHaveLength(0);
    s.close();
  });

  test("from a worker, the waivers of HQ are settled through HQ", async () => {
    const hq = new HqWorld(clock);
    hq.store((s) => fill(s, [finding("F1")], [["F1", "ok"]], [finding("F1")], null));
    const home = homeWith({
      ...CONFIG,
      hq: { host: "hq.tail.net", user: "dev", key: "/k" },
    });
    await review(home, hq);
    hq.store((s) => {
      expect(s.findingWaiversForCard(CARD)).toMatchObject([{ finding_id: "F1", recheck: "kept" }]);
      expect(rechecks(s)).toHaveLength(1);
      expect(s.eventsOfKind("review.waived-pass")).toHaveLength(1);
    });
  });
});
