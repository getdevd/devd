import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { checkHolds } from "../../../src/tick/done.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran, SequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const COMMIT = "a".repeat(40);
const VERIFIER = "ver-1";
const SECRET = "test-secret";
const IS_VERIFIER: true = true;
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\nC3 | kind: post-merge | assert: Main.\n";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertCard({
    card_id: CARD,
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: 1_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.appendEvent("card.landed", {
    card: "A-1",
    connection: "c",
    seq: 1,
    commit: COMMIT,
    repos: [],
  });
  store.recordLanding(CARD, COMMIT);
  store.appendEvent("verify.started", {
    card: "A-1",
    commit: COMMIT,
    round: 1,
    seq: 1,
    session: VERIFIER,
  });
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: TEXT,
    saved_at: 1,
  });
  const session = (role: "engineer" | "tl", id: string) =>
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : id === VERIFIER ? "ver:A-1" : "eng:A-1",
      role,
      card_id: role === "tl" ? null : "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(SECRET),
      ...(id === VERIFIER ? { verifier: IS_VERIFIER } : {}),
    });
  try {
    session("engineer", VERIFIER);
  } catch {
    // A base without verifier sessions refuses the row: the tests then fail by assertion.
  }
  // A report comes from the verifier session unless the call names another caller.
  const run = async (
    argv: readonly string[],
    given: Record<string, string> = {},
    stdin = "",
    transport?: CliDeps["transport"],
  ) => {
    const env =
      argv[1] === "report" || argv[1] === "report-stdin"
        ? { DEVD_SESSION_ID: VERIFIER, DEVD_SESSION_SECRET: SECRET, ...given }
        : given;
    let out = "";
    let err = "";
    const { factory } = fakeFactory({});
    const deps: CliDeps = {
      clock,
      transport,
      env: { HOME: home, ...env },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no runner");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => stdin,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  };
  const file = (entries: unknown) => {
    const path = join(home, "verdict.json");
    writeFileSync(path, JSON.stringify({ criteria: entries }));
    return path;
  };
  return { store, session, run, file, home };
}

const pass = (n: number) => ({
  n,
  verdict: "PASS",
  evidence: "ran it: ok",
  command: "cmd",
  output: "out",
});
const fail = (n: number) => ({ n, verdict: "FAIL", evidence: "GET /health gave 500" });

describe("devd pmv report", () => {
  test("HQ accepts the verifier's forwarded JSON and refuses a worker-supplied HQ path", async () => {
    const t = setup();
    const json = JSON.stringify({ criteria: [pass(2), pass(3)] });
    const argv = ["pmv", "report-stdin", "--card", "A-1"];
    const otherCard = await t.run(["pmv", "report-stdin", "--card", "A-2"], {}, json);
    expect(otherCard.err).toContain("not the verifier of A-2");
    expect((await t.run([...argv, "--file", t.file([pass(2), pass(3)])], {}, json)).code).toBe(2);
    expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
    expect((await t.run(argv, {}, json)).code).toBe(0);
    expect(t.store.getPmvVerdict("A-1", COMMIT)?.verdict).toBe("PASS");
  });

  test("a worker forwards the JSON without its file path and reserves exit one for a recorded FAIL", async () => {
    const t = setup();
    writeFileSync(
      join(t.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "m",
        hq: { host: "hq", user: "worker", key: "/worker-key" },
      }),
    );
    const transport = new SequencedTransport([
      ran(255, "", "connection lost"),
      ran(1, "2. FAIL\n3. PASS\nFAIL\n"),
    ]);
    const criteria = [fail(2), pass(3)];
    const file = t.file(criteria);
    const argv = ["pmv", "report", "--card", "A-1", "--file", file];
    expect(await t.run(argv, {}, "", transport)).toMatchObject({ code: 2, err: "connection lost" });
    expect((await t.run(argv, {}, "", transport)).code).toBe(1);
    expect(transport.calls[0]?.argv.slice(-4)).toEqual(["pmv", "report-stdin", "--card", "A-1"]);
    expect(transport.calls[0]?.argv).not.toContain(file);
    expect(transport.calls[0]?.opts.stdin).toBe(`${SECRET}\n${JSON.stringify({ criteria })}`);
  });

  test("a coordinator storage error is a refusal and leaves no verdict", async () => {
    const t = setup();
    const db = new Database(join(t.home, ".devd", "devd.db"));
    try {
      db.run(
        "CREATE TRIGGER reject_verdict BEFORE INSERT ON pmv_verdicts BEGIN SELECT RAISE(ABORT, 'storage error'); END",
      );
      const result = await t.run(
        ["pmv", "report-stdin", "--card", "A-1"],
        {},
        JSON.stringify({ criteria: [fail(2), pass(3)] }),
      );
      expect(result.code).toBe(2);
      expect(result.err).toContain("storage error");
      expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("stores a PASS for the landed commit; the card's check then holds", async () => {
    const t = setup();
    const res = await t.run([
      "pmv",
      "report",
      "--card",
      "A-1",
      "--file",
      t.file([pass(2), pass(3)]),
    ]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(t.store.getPmvVerdict("A-1", COMMIT)?.verdict).toBe("PASS");
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(true);
  });

  test("a FAIL entry stores a FAIL, exits 1 and the check does not hold", async () => {
    const t = setup();
    const res = await t.run([
      "pmv",
      "report",
      "--card",
      "A-1",
      "--file",
      t.file([fail(2), pass(3)]),
    ]);
    expect(res.code).toBe(1);
    expect(t.store.getPmvVerdict("A-1", COMMIT)?.verdict).toBe("FAIL");
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(false);
  });

  test("a report that misses a criterion is refused and stores nothing", async () => {
    const t = setup();
    const missing = await t.run(["pmv", "report", "--card", "A-1", "--file", t.file([pass(2)])]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("no entry for criterion 3");
    expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
  });
});

describe("who may report", () => {
  test("an Engineer session or no session is refused and nothing is stored", async () => {
    const t = setup();
    t.session("engineer", "eng-1");
    const argv = ["pmv", "report", "--card", "A-1", "--file", t.file([pass(2), pass(3)])];
    const engineer = await t.run(argv, { DEVD_SESSION_ID: "eng-1" });
    expect(engineer.code).toBe(2);
    expect(engineer.err).toContain("not the verifier");
    const owner = await t.run(argv, { DEVD_SESSION_ID: "" });
    expect(owner.code).toBe(2);
    expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
  });

  test("a verifier started for an earlier landing is refused after a new landing", async () => {
    const t = setup();
    t.store.appendEvent("card.landed", {
      card: "A-1",
      connection: "c",
      seq: 2,
      commit: COMMIT,
      repos: [{ repo_key: "r", commit_sha: "b".repeat(40) }],
    });
    const res = await t.run([
      "pmv",
      "report",
      "--card",
      "A-1",
      "--file",
      t.file([pass(2), pass(3)]),
    ]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("newest landing");
    expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
  });
});

describe("devd pmv waive and reopen", () => {
  const failed = async (t: ReturnType<typeof setup>) => {
    await t.run(["pmv", "report", "--card", "A-1", "--file", t.file([fail(2), pass(3)])]);
  };

  test("a TL waives a failed criterion with only a reason; the check then holds", async () => {
    const t = setup();
    await failed(t);
    t.session("tl", "tl-1");
    const res = await t.run(
      [
        "pmv",
        "waive",
        "--card",
        "A-1",
        "--criterion",
        "2",
        "--reason",
        "staging has no health route",
      ],
      { DEVD_SESSION_ID: "tl-1" },
    );
    expect(res.code).toBe(0);
    expect(res.out).toContain("staging has no health route");
    const waived = t.store.landedEventsOfKind("A-1", "pmv.waived");
    expect(waived.map((e) => [e.data.criterion, e.data.reason, e.data.by])).toEqual([
      [2, "staging has no health route", "tl-1"],
    ]);
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(true);
  });

  test("an Engineer session is refused and nothing is written", async () => {
    const t = setup();
    await failed(t);
    t.session("engineer", "eng-1");
    const res = await t.run(
      ["pmv", "waive", "--card", "A-1", "--criterion", "2", "--reason", "it does not matter"],
      { DEVD_SESSION_ID: "eng-1" },
    );
    expect(res.code).toBe(2);
    expect(res.err).toContain("only a TL or EM session or the owner may do this");
    expect(t.store.landedEventsOfKind("A-1", "pmv.waived")).toHaveLength(0);
    expect(checkHolds(t.store, "A-1", COMMIT)).toBe(false);
  });

  test("a criterion that did not fail cannot be waived", async () => {
    const t = setup();
    await failed(t);
    const res = await t.run([
      "pmv",
      "waive",
      "--card",
      "A-1",
      "--criterion",
      "3",
      "--reason",
      "no reason needed",
    ]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("did not fail");
  });

  test("a waiver before the card landed says to edit the card", async () => {
    const t = setup();
    t.session("tl", "tl-1");
    const res = await t.run(
      ["pmv", "waive", "--card", "B-2", "--criterion", "2", "--reason", "owner dropped it"],
      { DEVD_SESSION_ID: "tl-1" },
    );
    expect(res.code).toBe(2);
    expect(res.err).toContain("has not landed");
    expect(res.err).toContain("devd card edit B-2 --body-file <path> --project <name>");
    expect(res.err).toContain("Decided line");
    expect(t.store.landedEventsOfKind("B-2", "pmv.waived")).toHaveLength(0);
  });

  test("a waiver after landing and before a verdict says to wait or verify", async () => {
    const t = setup();
    t.session("tl", "tl-1");
    const res = await t.run(
      ["pmv", "waive", "--card", "A-1", "--criterion", "2", "--reason", "owner dropped it"],
      { DEVD_SESSION_ID: "tl-1" },
    );
    expect(res.code).toBe(2);
    expect(res.err).toContain(COMMIT.slice(0, 12));
    expect(res.err).toContain("no verdict exists yet");
    expect(res.err).toContain("Wait for the verdict, or run the verification");
    expect(t.store.landedEventsOfKind("A-1", "pmv.waived")).toHaveLength(0);
  });

  test("reopen is for a TL, an EM or the owner", async () => {
    const t = setup();
    t.session("engineer", "eng-1");
    const refused = await t.run(["pmv", "reopen", "--card", "A-1", "--reason", "try again"], {
      DEVD_SESSION_ID: "eng-1",
    });
    expect(refused.code).toBe(2);
    const done = await t.run(["pmv", "reopen", "--card", "A-1", "--reason", "try again"]);
    expect(done.code).toBe(0);
    expect(t.store.cardEventsOfKind("A-1", "verify.reopened")).toHaveLength(1);
  });
});

describe("devd pmv report and the cause of a cannot-judge criterion", () => {
  const judge = (n: number, cause?: { kind: string; resource: string }) => ({
    n,
    verdict: "CANNOT_JUDGE",
    evidence: "no key",
    ...(cause === undefined ? {} : { cause }),
  });
  const send = (t: ReturnType<typeof setup>, entries: unknown[]) =>
    t.run(["pmv", "report-stdin", "--card", "A-1"], {}, JSON.stringify({ criteria: entries }));

  test("a cannot-judge criterion needs a cause; PASS needs none; the stored criterion holds its cause", async () => {
    const t = setup();
    t.store.addGapResource("p", "credential", "staging-key");
    const without = await send(t, [judge(2), pass(3)]);
    expect(without.code).toBe(2);
    expect(without.err).toContain('needs "cause"');
    expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
    const cause = { kind: "credential", resource: "staging-key" };
    expect((await send(t, [judge(2, cause), pass(3)])).code).toBe(0);
    const stored = t.store.getPmvVerdict("A-1", COMMIT);
    expect(stored?.verdict).toBe("CANNOT_JUDGE");
    expect(JSON.parse(stored?.criteria ?? "[]")[0].cause).toEqual({ ...cause, project: "p" });
  });

  test("only a name listed for the project and kind is stored; a refusal prints the list", async () => {
    const t = setup();
    t.store.addGapResource("p", "credential", "staging-key");
    const unlisted = await send(t, [
      judge(2, { kind: "credential", resource: "other-key" }),
      pass(3),
    ]);
    expect(unlisted.code).toBe(2);
    expect(unlisted.err).toContain("listed: staging-key");
    expect(t.store.getPmvVerdict("A-1", COMMIT)).toBeNull();
    const listed = await send(t, [
      judge(2, { kind: "credential", resource: "staging-key" }),
      pass(3),
    ]);
    expect(listed.code).toBe(0);
  });
});
