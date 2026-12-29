/**
 * `devd done` for a landed card whose only open criteria are post-deploy criteria of the
 * verifier: it records `card.done` and not `card.held`, and the card stays verifying.
 */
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
const UNIT = "C1 | kind: unit | assert: One.\n";
const DEPLOY =
  "C2 | kind: post-deploy | actor: verifier | host: hq | output: ~/p/two.txt | assert: host: hq; output: ~/p/two.txt\n";
const MERGE =
  "C3 | kind: post-merge | actor: verifier | host: hq | assert: It works after merge.\n";
const crit = (fail: number) =>
  JSON.stringify([1, 2].map((n) => ({ n, verdict: n === fail ? "FAIL" : "PASS", evidence: "e" })));

async function run(criteria: string, verdict: "FAIL" | null) {
  const clock = new FakeClock(1_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertCard({
    card_id: CARD,
    repo: "/r/r",
    card_class: null,
    spawn_time: 1,
    merge_time: 1_000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.finishLanding({
    card_id: CARD,
    commit: SHA,
    repo: "/r/r",
    merge_time: 1_000,
    card_class: "1-3",
    connection: "c",
  });
  store.recordLanding(CARD, SHA);
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: `## Acceptance criteria\n\n${criteria}`,
    saved_at: 1,
  });
  if (verdict !== null)
    store.recordPmvVerdict({ card_id: CARD, commit_sha: SHA, verdict, criteria: crit(1) }, USAGE);
  const unexpected = (): never => {
    throw new Error("no tracker, review or code host");
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: unexpected,
    reviewer: unexpected,
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    codeHost: unexpected,
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => "",
  };
  const code = await main(["done", "--card", "A-1"], deps);
  const kinds = store.cardEvents("A-1").map((e) => e.kind);
  return { code, kinds, state: () => store.cardLandingState("A-1") };
}

const count = (kinds: string[], kind: string) => kinds.filter((k) => k === kind).length;

describe("devd done for a landed card of a verifier criterion", () => {
  test("only a post-deploy criterion of the verifier is left: one card.done, no card.held", async () => {
    const r = await run(UNIT + DEPLOY, null);
    expect(r.code).toBe(0);
    expect(count(r.kinds, "card.done")).toBe(1);
    expect(count(r.kinds, "card.held")).toBe(0);
    expect(r.state()).toMatchObject({ state: "verifying", substate: "landed" });
  });

  test("another criterion of the verifier is still held for its verdict", async () => {
    const r = await run(UNIT + DEPLOY + MERGE, null);
    expect(count(r.kinds, "card.held")).toBe(1);
    expect(count(r.kinds, "card.done")).toBe(0);
  });

  test("a failed criterion that a worker can fix is refused and writes nothing", async () => {
    const r = await run(UNIT + DEPLOY, "FAIL");
    expect(r.code).toBe(1);
    expect(count(r.kinds, "card.done")).toBe(0);
    expect(count(r.kinds, "card.held")).toBe(0);
  });
});
