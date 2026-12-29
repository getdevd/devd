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
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n";
const SESSION = "00000000-0000-4000-8000-0000000000f1";
const sha = (n: number) => String(n).repeat(40);

/** A release session of the cards A-1, B-1 and C-1, led by A-1. */
function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const cards = ["A-1", "B-1", "C-1"];
  for (const [i, id] of cards.entries()) {
    store.upsertCard({
      card_id: CardId.parse(id),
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
    store.appendEvent("card.landed", { card: id, connection: "c", seq: 1, commit: sha(i + 1) });
    store.recordLanding(CardId.parse(id), sha(i + 1));
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "t",
      description: TEXT,
      saved_at: 1,
    });
  }
  store.insertSession({
    session_id: SESSION,
    name: "ver:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: SESSION,
    cwd: home,
    status: "running",
    started_at: 3_000,
    verifier: true,
  });
  store.appendEvent("verify.batch", {
    session: SESSION,
    release: "1.0.0",
    cards: cards.map((card, i) => ({ card, commit: sha(i + 1), seq: 1 })),
  });
  const runner = new StubRunner();
  runner.status_.set(SESSION, "running");
  const pass = (id: string, n: number) =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(id),
        commit_sha: sha(n),
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      USAGE,
    );
  const unexpected = (): never => {
    throw new Error("no tracker, review or code host");
  };
  let err = "";
  const deps = (env: Record<string, string>): CliDeps => ({
    clock,
    env: { HOME: home, ...env },
    cwd: home,
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: unexpected,
    reviewer: unexpected,
    verifyResults: storedVerifyResults,
    runner: () => runner,
    codeHost: unexpected,
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => "",
  });
  const done = async (env: Record<string, string> = {}) => {
    err = "";
    const code = await main(["done", "--card", "A-1"], deps(env));
    return { code, err };
  };
  const doneEvents = () => store.eventsOfKind("card.done").map((e) => e.data.card);
  return { store, runner, pass, done, doneEvents, clock };
}

describe("devd done by the verifier of a release", () => {
  test("C6: it is refused while a member has no verdict, and runs after the last report", async () => {
    const w = world();
    w.pass("A-1", 1);
    const refused = await w.done();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("refused: the release session has no verdict for B-1, C-1");
    expect(w.doneEvents()).toEqual([]);
    expect(w.runner.stops).toEqual([]);
    w.pass("B-1", 2);
    w.pass("C-1", 3);
    const ran = await w.done();
    expect(ran.code).toBe(0);
    expect(w.doneEvents()).toContain("A-1");
    expect(w.runner.stops).toEqual([SESSION]);
  });

  test("C6: a member that is Done or landed again is not named", async () => {
    const w = world();
    w.pass("A-1", 1);
    w.store.appendEvent("card.done", { card: "B-1", session: null });
    w.store.appendEvent("card.landed", { card: "C-1", connection: "c", seq: 2, commit: sha(9) });
    w.store.recordLanding(CardId.parse("C-1"), sha(9));
    const ran = await w.done();
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    expect(w.doneEvents()).toContain("A-1");
  });

  test("C6: a verifier session with no batch is not held", async () => {
    const w = world();
    // The batch names the session; a session of another id has none.
    w.store.recordSessionExit(SESSION, "done");
    const own = "00000000-0000-4000-8000-0000000000f2";
    w.store.insertSession({
      session_id: own,
      name: "ver:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: own,
      cwd: "/r",
      status: "running",
      started_at: 4_000,
      verifier: true,
    });
    w.runner.status_.set(own, "running");
    w.clock.advance(1_000);
    w.pass("A-1", 1);
    const ran = await w.done();
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    expect(w.doneEvents()).toContain("A-1");
    expect(w.runner.stops).toEqual([own]);
  });

  test("C6: a session that is not a verifier is not held by a batch", async () => {
    const w = world();
    w.store.recordSessionExit(SESSION, "done");
    // A resumed Engineer of the card: the batch of the earlier verifier does not hold it.
    const eng = "00000000-0000-4000-8000-0000000000e1";
    w.store.insertSession({
      session_id: eng,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: eng,
      cwd: "/r",
      status: "running",
      started_at: 4_000,
    });
    w.runner.status_.set(eng, "running");
    w.pass("A-1", 1);
    const ran = await w.done();
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    expect(w.doneEvents()).toContain("A-1");
    expect(w.runner.stops).toEqual([eng]);
  });
});
