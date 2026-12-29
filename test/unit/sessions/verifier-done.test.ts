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

const CARD = CardId.parse("A-1");
const SHA = "a".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n";
const ENGINEER = "00000000-0000-4000-8000-0000000000e1";
const flag = (verifier: boolean): { verifier?: true } => (verifier ? { verifier: true } : {});
const VERIFIER = "00000000-0000-4000-8000-0000000000f1";

/** A landed card whose Engineer stopped and whose verifier runs, with a stored verdict. */
async function world(verdict: "PASS" | "FAIL") {
  // The session row of a verifier is the code this card adds: asserted before it is used.
  const { SessionRow } = await import("../../../src/core/store.ts");
  expect("verifier" in SessionRow.shape).toBe(true);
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
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(CARD, SHA);
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: TEXT,
    saved_at: 1,
  });
  const row = (id: string, verifier: boolean) =>
    store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: verifier ? 3_000 : 1_000,
      ...flag(verifier),
    });
  row(ENGINEER, false);
  store.recordSessionExit(ENGINEER, "stop");
  row(VERIFIER, true);
  const runner = new StubRunner();
  runner.status_.set(VERIFIER, "running");
  store.recordPmvVerdict(
    {
      card_id: CARD,
      commit_sha: SHA,
      verdict,
      criteria: JSON.stringify([{ n: 1, verdict, evidence: "e" }]),
    },
    USAGE,
  );
  const unexpected = (): never => {
    throw new Error("no tracker, review or code host");
  };
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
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
  };
  store.close();
  const done = async () => {
    const code = await main(["done", "--card", "A-1"], deps);
    const reopened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!reopened.ok) throw new Error(reopened.error.kind);
    return { code, err, store: reopened.value, runner };
  };
  return { done };
}

describe("devd done by the verifier of a landed card", () => {
  test("after a PASS it records the done and ends the verifier, which frees the slot", async () => {
    const w = await world("PASS");
    const { code, store, runner } = await w.done();
    expect(code).toBe(0);
    expect(store.cardEvents("A-1").map((e) => e.kind)).toContain("card.done");
    expect(runner.stops).toEqual([VERIFIER]);
    expect(store.runningSessions().filter((r) => r.card_id === "A-1")).toEqual([]);
    expect(store.getSession(VERIFIER)?.exit_reason).toBe("done");
    store.close();
  });

  test("after a FAIL it is refused and the verifier keeps running", async () => {
    const w = await world("FAIL");
    const { code, store, runner } = await w.done();
    expect(code).toBe(1);
    expect(store.cardEvents("A-1").map((e) => e.kind)).not.toContain("card.done");
    expect(runner.stops).toEqual([]);
    store.close();
  });
});
