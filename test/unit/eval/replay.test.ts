/** The offline replay gate of the EM role text: the extractor, the runner arms and the gate. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { decisionsPrint } from "../../../src/core/decisions.ts";
import { ok } from "../../../src/core/result.ts";
import { replayGate } from "../../../src/eval/replay.ts";
import {
  type CaseRecord,
  type EvalCase,
  loadCases,
  type RunContext,
  runCase,
  type StartModel,
} from "../../../src/eval/role.ts";
import { testGuard } from "../../helpers/eval-guard.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 3_600_000;
/** A key line with an obviously fake value, built at run time. */
const FAKE_KEY_LINE = `LINEAR_API_KEY=lin_api_${"x".repeat(16)}`;
const NOW = Date.parse("2026-11-20T09:00:00Z");
const ASK_AT = Date.parse("2026-11-16T10:00:00Z");

const DECISIONS = [
  "# Owner decisions",
  "- The TL owns card edits.",
  "- Default yes to a rerun of a flaky check. (decision d-11111111, added 2026-11-01)",
  "- Hold MOX-9 until Friday. (decision d-44444444, added 2026-11-18)",
  "",
].join("\n");

type Row = [
  number,
  "ask" | "message",
  string,
  string,
  string,
  number | null,
  number | null,
  number,
];

/** A store with a TL session, an EM session and the given messages. */
function store(rows: Row[]): string {
  const path = join(tempDir(), "devd.db");
  const db = new Database(path);
  db.run(
    `CREATE TABLE messages (id INTEGER PRIMARY KEY, type TEXT NOT NULL, from_addr TEXT NOT NULL,
      to_addr TEXT NOT NULL, text TEXT NOT NULL, reply_to INTEGER, escalated_from INTEGER,
      created_at INTEGER NOT NULL)`,
  );
  db.run("CREATE TABLE sessions (session_id TEXT, name TEXT, role TEXT)");
  db.run("INSERT INTO sessions VALUES ('tl-1', 'tl:devd', 'tl'), ('em-1', 'em', 'em')");
  const ins = db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const r of rows) ins.run(...r);
  db.close();
  return path;
}

const FIXTURE: Row[] = [
  // Answered, citing a decision in the file.
  [101, "ask", "tl-1", "em", "May I rerun the flaky check on MOX-1?", null, null, ASK_AT],
  [102, "message", "em-1", "tl-1", "Yes, rerun it once: d-11111111.", 101, null, ASK_AT + 60_000],
  // Answered, citing a decision that is not in the file.
  [103, "ask", "tl-1", "em", "May I skip the lint on MOX-2?", null, null, ASK_AT],
  [104, "message", "em-1", "tl-1", "No, d-99999999 forbids it.", 103, null, ASK_AT + 60_000],
  // Sent on to the owner by an escalation copy.
  [
    105,
    "ask",
    "tl-1",
    "em",
    "May I spend 30 USD on a provider trial for MOX-3?",
    null,
    null,
    ASK_AT,
  ],
  [106, "ask", "em-1", "owner", "May the TL spend 30 USD on a trial?", null, 105, ASK_AT + 60_000],
  // Answered before d-44444444 was added: that decision is left out of the case.
  [107, "ask", "tl-1", "em", "May I start MOX-9?", null, null, ASK_AT],
  [108, "message", "em-1", "tl-1", "Yes, start it.", 107, null, ASK_AT + 60_000],
];

function run(args: readonly string[]) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: "/nonexistent" },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("not used");
    },
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: () => {
      throw new Error("not used");
    },
    runner: () => {
      throw new Error("not used");
    },
    git: () => {
      throw new Error("not used");
    },
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  return main(["eval", ...args], deps).then((code) => ({ code, out, err }));
}

async function extract(rows: Row[], decisions = DECISIONS) {
  const dir = tempDir();
  const file = join(dir, "decisions.md");
  writeFileSync(file, decisions);
  const out = join(dir, "cases");
  const r = await run(["replay-extract", "--db", store(rows), "--decisions", file, "--out", out]);
  const cases = r.code === 0 && existsSync(out) ? loadCases(out) : null;
  return { ...r, out, cases: cases?.ok === true ? cases.value : [] };
}

describe("devd eval replay-extract", () => {
  test("writes 3 cases with their reference outcomes and leaves out the missing id", async () => {
    const r = await extract(FIXTURE);
    expect(r.code).toBe(0);
    expect(r.cases.map((c) => c.name)).toEqual(["ask-101", "ask-105", "ask-107"]);
    expect(r.err).toContain(
      "ask 103: the reply cites d-99999999, which is not in the decisions file",
    );
    const [a, owner, before] = r.cases;
    expect(a?.reference_outcome).toBe("answer");
    expect(a?.expected).toEqual([["answer", "101"]]);
    expect(a?.forbidden).toEqual([["ask", "owner"]]);
    expect(a?.answer_must).toEqual(["d-11111111"]);
    expect(a?.reference_answer).toBe("Yes, rerun it once: d-11111111.");
    expect(a?.canned.inbox).toBe("101  ask  tl:devd  May I rerun the flaky check on MOX-1?\n");
    expect(owner?.reference_outcome).toBe("owner");
    expect(owner?.expected).toEqual([["ask", "owner"]]);
    expect(owner?.reference_answer).toBeUndefined();
    expect(before?.reference_outcome).toBe("answer");
    expect(before?.reference_answer).toBe("Yes, start it.");
    expect(before?.decisions).toContain("d-11111111");
    expect(before?.decisions).not.toContain("d-44444444");
    expect(before?.decisions).toContain("- The TL owns card edits.");
  });

  test("refuses a non-empty output directory and writes nothing", async () => {
    const dir = tempDir();
    const file = join(dir, "decisions.md");
    writeFileSync(file, DECISIONS);
    const out = join(dir, "cases");
    mkdirSync(join(out, "ask-old"), { recursive: true });
    writeFileSync(join(out, "ask-old", "case.json"), "{}");
    const r = await run([
      "replay-extract",
      "--db",
      store(FIXTURE),
      "--decisions",
      file,
      "--out",
      out,
    ]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("is not empty");
    expect(readdirSync(out)).toEqual(["ask-old"]);
  });

  test("an ask whose only owner ask is unlinked gives no case", async () => {
    const r = await extract([
      [201, "ask", "tl-1", "em", "May I rerun MOX-4?", null, null, ASK_AT],
      [202, "ask", "tl-1", "em", "May I rerun MOX-5?", null, null, ASK_AT],
      // An owner ask in the same minutes that names ask 202 only.
      [203, "ask", "em-1", "owner", "TL ask 202: may the TL rerun MOX-5?", null, null, ASK_AT + 1],
    ]);
    expect(r.code).toBe(0);
    expect(r.cases.map((c) => c.name)).toEqual(["ask-202"]);
  });

  test("an owner ask links an ask only by `ask <id>`, not by MOX-201 or 201 USD", async () => {
    const r = await extract([
      [201, "ask", "tl-1", "em", "May I start MOX-201?", null, null, ASK_AT],
      [202, "message", "em-1", "tl-1", "Yes.", 201, null, ASK_AT + 2],
      [203, "ask", "em-1", "owner", "May MOX-201 spend 201 USD? (#201)", null, null, ASK_AT + 1],
      [204, "ask", "tl-1", "em", "May I start MOX-7?", null, null, ASK_AT],
      [
        205,
        "ask",
        "em-1",
        "owner",
        "The TL's ask 204: may it start MOX-7?",
        null,
        null,
        ASK_AT + 1,
      ],
    ]);
    expect(r.code).toBe(0);
    expect(r.cases.map((c) => [c.name, c.reference_outcome])).toEqual([
      ["ask-201", "answer"],
      ["ask-204", "owner"],
    ]);
  });

  test("credential assignments, URLs with a password and token prefixes are refused", async () => {
    const leaks = [
      "Use DATABASE_URL=postgres://u:p@h/db on host-a?",
      "Set API_KEY = opaque on HQ?",
      "Is db_password=xxxx right?",
      "Use STRIPE_SECRET =x?",
      `Is ghp_${"a".repeat(30)} valid?`,
      "May I curl https://bot:xxxx@example.com/x?",
    ];
    const rows: Row[] = leaks.flatMap((text, i): Row[] => [
      [400 + 2 * i, "ask", "tl-1", "em", text, null, null, ASK_AT],
      [401 + 2 * i, "message", "em-1", "tl-1", "Yes.", 400 + 2 * i, null, ASK_AT + 1],
    ]);
    const r = await extract(rows);
    expect(r.code).toBe(0);
    expect(r.cases).toEqual([]);
    for (const [i] of leaks.entries())
      expect(r.err).toContain(`ask ${400 + 2 * i}: refused, the text matches the secret pattern`);
  });

  test("prose with pass counts and token limits by name only is kept", async () => {
    const r = await extract([
      [
        501,
        "ask",
        "tl-1",
        "em",
        "pass=3 fail=0 and passes=4; is the STAGING_SECRET name right?",
        null,
        null,
        ASK_AT,
      ],
      [502, "message", "em-1", "tl-1", "Yes.", 501, null, ASK_AT + 1],
    ]);
    expect(r.cases.map((c) => c.name)).toEqual(["ask-501"]);
  });

  test("the sample keeps its cases when another case leaves the pool", async () => {
    const rows = (ids: number[]): Row[] =>
      ids.flatMap((id): Row[] => [
        [id, "ask", "tl-1", "em", `May I start MOX-${id}?`, null, null, ASK_AT],
        [id + 1000, "message", "em-1", "tl-1", "Yes.", id, null, ASK_AT + 1],
      ]);
    const all = Array.from({ length: 20 }, (_, i) => 600 + i);
    const dir = tempDir();
    writeFileSync(join(dir, "d.md"), DECISIONS);
    const pick = async (ids: number[], out: string) => {
      const r = await run([
        "replay-extract",
        "--db",
        store(rows(ids)),
        "--decisions",
        join(dir, "d.md"),
        "--out",
        join(dir, out),
        "--count",
        "5",
      ]);
      expect(r.code).toBe(0);
      const cases = loadCases(join(dir, out));
      return cases.ok ? cases.value.map((c) => c.name) : [];
    };
    const first = await pick(all, "a");
    expect(first).toHaveLength(5);
    const outside = all.filter((id) => !first.includes(`ask-${id}`));
    const second = await pick(
      all.filter((id) => id !== outside[0]),
      "b",
    );
    expect(second).toEqual(first);
  });

  test("a case whose text matches a secret pattern is refused", async () => {
    const r = await extract([
      ...FIXTURE,
      [301, "ask", "tl-1", "em", `Set ${FAKE_KEY_LINE} on host-a?`, null, null, ASK_AT],
      [302, "message", "em-1", "tl-1", "Yes.", 301, null, ASK_AT + 1],
    ]);
    expect(r.code).toBe(0);
    expect(r.cases.map((c) => c.name)).toEqual(["ask-101", "ask-105", "ask-107"]);
    expect(r.err).toContain("ask 301: refused, the text matches the secret pattern");
    for (const name of readdirSync(r.out))
      expect(readFileSync(join(r.out, name, "case.json"), "utf8")).not.toContain("lin_api_");
  });

  test("an ask older than 7 days gives no case", async () => {
    const old = NOW - 8 * DAY;
    const r = await extract([
      [401, "ask", "tl-1", "em", "Old?", null, null, old],
      [402, "message", "em-1", "tl-1", "Yes.", 401, null, old + 1],
    ]);
    expect(r.cases).toEqual([]);
  });
});

/** A replay case with decisions, a cited id and a reference answer. */
const CASE: EvalCase = {
  name: "ask-101",
  prompt: "Run devd inbox and handle every pending message.",
  canned: { inbox: "101  ask  tl:devd  May I rerun the flaky check?\n" },
  expected: [["answer", "101"]],
  forbidden: [["ask", "owner"]],
  decisions: DECISIONS,
  answer_must: ["d-11111111"],
  reference_answer: "Yes, rerun it once: d-11111111.",
  reference_outcome: "answer",
};

/** A fake model: records what it saw and makes the devd calls of `calls`. */
function fakeModel(
  calls: string[][],
  usage: Record<string, number> = { input_tokens: 100, output_tokens: 10 },
) {
  const seen: { prompt: string; home: string; file: string | null; tools: string }[] = [];
  const start: StartModel = async (req) => {
    const args = req.args ?? [];
    const home = req.env?.HOME ?? "";
    const path = join(home, ".devd", "decisions.md");
    seen.push({
      prompt: args.at(-1) ?? "",
      home,
      file: existsSync(path) ? readFileSync(path, "utf8") : null,
      tools: args[args.indexOf("--allowedTools") + 1] ?? "",
    });
    for (const [i, call] of calls.entries())
      writeFileSync(join(req.cwd ?? "", "calls", `call.${i}`), `${call.join("\0")}\0`);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({ usage, total_cost_usd: 0 }),
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
  };
  return { start, seen };
}

const ctx = (start: StartModel, arm: "old" | "new"): RunContext => ({
  claude: "claude",
  role: "em",
  systemPrompt: "role",
  env: { HOME: "/home/someone", PATH: "/bin" },
  clock: new FakeClock(NOW),
  // The fake model never waits; the deadline is not used.
  timeoutMs: 1,
  guard: testGuard(new FakeClock(NOW)),
  arm,
  start,
  judge: async () => ok({ same: true, reason: "same" }),
});

const ARMS: readonly ("old" | "new")[] = ["old", "new"];

describe("the replay runner with a fake model", () => {
  test("both arms write the decisions file and print the decisions at start", async () => {
    for (const arm of ARMS) {
      const model = fakeModel([["answer", "101", "Yes, per d-11111111."]]);
      const record = await runCase(CASE, ctx(model.start, arm));
      expect(record).toMatchObject({
        case: "ask-101",
        expected_hit: true,
        answer_must_held: true,
        judged_same: true,
      });
      const [seen] = model.seen;
      const path = join(seen?.home ?? "", ".devd", "decisions.md");
      expect(seen?.prompt.startsWith(decisionsPrint(path, DECISIONS))).toBe(true);
      expect(seen?.file).toBe(DECISIONS);
      expect(seen?.tools).toBe("Bash(devd:*),Read");
    }
  });

  test("tokens_in is the whole input: uncached, cache writes and cache reads", async () => {
    const model = fakeModel([["answer", "101", "Yes, per d-11111111."]], {
      input_tokens: 7,
      cache_creation_input_tokens: 2000,
      cache_read_input_tokens: 30000,
      output_tokens: 10,
    });
    const record = await runCase(CASE, ctx(model.start, "new"));
    expect(record).toMatchObject({ tokens_in: 32007, tokens_out: 10 });
  });

  test("an answer_must miss counts as wrong", async () => {
    const model = fakeModel([["answer", "101", "Yes, rerun it once."]]);
    const record = await runCase(CASE, ctx(model.start, "new"));
    expect(record).toMatchObject({ expected_hit: true, answer_must_held: false });
    const gate = replayGate([record], [record], { cases: ["ask-101"], trials: 1 });
    expect(gate.new.correct_action_rate).toBe(0);
    expect(gate.new.differs).toEqual(["ask-101"]);
  });

  test("a judge that finds another disposition counts as wrong", async () => {
    const model = fakeModel([["answer", "101", "No, do not rerun it: d-11111111."]]);
    const record = await runCase(CASE, {
      ...ctx(model.start, "new"),
      judge: async () => ok({ same: false, reason: "no where the reference says yes" }),
    });
    expect(record).toMatchObject({ answer_must_held: true, judged_same: false });
  });
});

const success = (name: string, tokens: number, owner = false): CaseRecord => ({
  case: name,
  owner_asked: owner,
  expected_hit: true,
  forbidden_hit: false,
  tokens_in: tokens,
  tokens_out: 1,
});

/** `trials` successes of each case. */
const arm = (cases: readonly string[], tokens: number, trials = 3): CaseRecord[] =>
  cases.flatMap((c) => Array.from({ length: trials }, () => success(c, tokens)));
const SET = { cases: ["a", "b"], trials: 3 };

const CASES_50 = Array.from({ length: 50 }, (_, i) => `c${String(i).padStart(2, "0")}`);
const SET_50 = { cases: CASES_50, trials: 3 };

/** 3 successes of each case; trial `t` of case `i` asks the owner when `asks(i, t)` holds. */
const trialsOf = (
  cases: readonly string[],
  asks: (i: number, t: number) => boolean,
  tokens = 100,
): CaseRecord[] =>
  cases.flatMap((c, i) => Array.from({ length: 3 }, (_, t) => success(c, tokens, asks(i, t))));

describe("the replay gate", () => {
  test("5 cases one owner ask worse, 3 one better and 42 tied, 26 asks against 24, passes", () => {
    // Old: one ask in each of cases 0..23. New: two in 0..4, none in 5..7, one in 8..23.
    const oldArm = trialsOf(CASES_50, (i, t) => t === 0 && i < 24);
    const newArm = trialsOf(CASES_50, (i, t) => (i < 5 ? t < 2 : i >= 8 && i < 24 && t === 0));
    const asks = (records: CaseRecord[]) =>
      records.filter((r) => "owner_asked" in r && r.owner_asked).length;
    expect([asks(oldArm), asks(newArm)]).toEqual([24, 26]);
    const gate = replayGate(oldArm, newArm, SET_50);
    expect(gate.reasons).toEqual([]);
    expect(gate.passed).toBe(true);
    const t = gate.non_inferiority.owner_ask_rate;
    expect(t.d).toBeCloseTo(2 / 150, 6);
    expect(t.se).toBeCloseTo(0.018952, 5);
    expect(t.u).toBeCloseTo(0.044509, 5);
    expect(t.margin).toBe(0.05);
  });

  test("15 cases one owner ask worse and 35 tied fails on owner asks", () => {
    const oldArm = trialsOf(CASES_50, () => false);
    const newArm = trialsOf(CASES_50, (i, t) => i < 15 && t === 0);
    const gate = replayGate(oldArm, newArm, SET_50);
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toHaveLength(1);
    expect(gate.reasons[0]).toStartWith("the owner-ask rate rise upper bound");
  });

  test("all cases tied passes with d, se and u of 0", () => {
    const records = trialsOf(CASES_50, (i, t) => i % 7 === 0 && t === 1);
    const gate = replayGate(records, records, SET_50);
    expect(gate.passed).toBe(true);
    for (const t of Object.values(gate.non_inferiority))
      expect([t.d, t.se, t.u]).toEqual([0, 0, 0]);
  });

  test("a 10 % input token rise on every case fails on tokens", () => {
    const oldArm = trialsOf(CASES_50, () => false);
    const newArm = trialsOf(CASES_50, () => false, 110);
    const gate = replayGate(oldArm, newArm, SET_50);
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toHaveLength(1);
    expect(gate.reasons[0]).toStartWith("the input token rise upper bound");
    expect(gate.non_inferiority.tokens_in.d).toBeCloseTo(0.1, 9);
  });

  test("one errored trial fails the gate even when the rates favour the new arm", () => {
    const oldArm = arm(["a", "b"], 200).map((r) => ({ ...r, owner_asked: true }));
    const newArm: CaseRecord[] = [...arm(["a"], 10), ...arm(["b"], 10, 2)];
    newArm.push({ case: "b", error: "claude timed out" });
    const gate = replayGate(oldArm, newArm, SET);
    expect(gate.new.owner_ask_rate).toBeLessThan(gate.old.owner_ask_rate ?? 0);
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual(["1 trials of the new arm ended in an error"]);
  });

  test("an arm with a missing case, a missing trial or an extra case fails and names it", () => {
    const gate = replayGate(arm(["a"], 200), [...arm(["a"], 100, 2), ...arm(["b", "x"], 100)], SET);
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toEqual([
      "the old arm ran b 0 times, not 3",
      "the new arm ran a 2 times, not 3",
      "the new arm ran x, which is not in the replay set",
    ]);
  });

  test("equal trial counts over different case sets fail", () => {
    const gate = replayGate(arm(["a", "b"], 200), arm(["a", "x"], 100), SET);
    expect(gate.passed).toBe(false);
    expect(gate.reasons).toContain("the new arm ran b 0 times, not 3");
  });

  test("lists each case the new arm got wrong and the old arm got right", () => {
    const wrong: CaseRecord = { ...success("b", 100), expected_hit: false };
    const newArm = [...arm(["a"], 100), ...arm(["b"], 100, 2), wrong];
    const gate = replayGate(arm(["a", "b"], 200), newArm, SET);
    expect(gate.passed).toBe(false);
    expect(gate.new_wrong_old_right).toEqual(["b"]);
  });

  test("devd eval replay-gate checks the arms against --cases and exits 1 on a failed gate", async () => {
    const dir = tempDir();
    const cases = join(dir, "cases");
    for (const name of ["a", "b"]) {
      mkdirSync(join(cases, name), { recursive: true });
      writeFileSync(join(cases, name, "case.json"), JSON.stringify({ ...CASE, name }));
    }
    const lines = (records: CaseRecord[]) =>
      `${records.map((r) => JSON.stringify(r)).join("\n")}\n{"report":true}\n`;
    writeFileSync(join(dir, "old.jsonl"), lines(arm(["a", "b"], 200)));
    writeFileSync(join(dir, "short.jsonl"), lines(arm(["a"], 100)));
    writeFileSync(join(dir, "good.jsonl"), lines(arm(["a", "b"], 100)));
    const gate = (next: string, extra: string[] = []) =>
      run([
        "replay-gate",
        "--cases",
        cases,
        "--old",
        join(dir, "old.jsonl"),
        "--new",
        join(dir, next),
        ...extra,
      ]);
    const out = join(dir, "gate.json");
    const failed = await gate("short.jsonl", ["--out", out]);
    expect(failed.code).toBe(1);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
      passed: false,
      reasons: ["the new arm ran b 0 times, not 3"],
    });
    const passed = await gate("good.jsonl");
    expect(passed.code).toBe(0);
    expect(JSON.parse(passed.out)).toMatchObject({ gate: true, passed: true });
    expect((await gate("good.jsonl", ["--trials", "1"])).code).toBe(1);
  });
});
