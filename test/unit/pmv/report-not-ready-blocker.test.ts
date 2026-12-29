/**
 * A verifier report for a card that has not landed is refused and opens one blocker for the
 * project of the card's newest Engineer, with the typed cause. Runs the real `devd pmv report`.
 * Command: bun test test/unit/pmv/report-not-ready-blocker.test.ts
 */
import { expect, test } from "bun:test";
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
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const IS_VERIFIER: true = true;

const TEXT =
  "## Acceptance criteria\n\nC1 | kind: post-merge | assert: Main.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n";

async function reportOf(landed: boolean, criteria: unknown, twice = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (id: string, verifier: boolean) =>
    store.insertSession({
      session_id: id,
      name: verifier ? "ver:A-1" : "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: START,
      secret_hash: hashSessionSecret("s"),
      ...(verifier ? { verifier: IS_VERIFIER } : {}),
    });
  row("eng-1", false);
  row("ver-1", true);
  if (landed) {
    const commit = "a".repeat(40);
    store.upsertCard({
      card_id: CardId.parse("A-1"),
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
    store.appendEvent("card.landed", { card: "A-1", connection: "c", seq: 1, commit, repos: [] });
    store.recordLanding(CardId.parse("A-1"), commit);
    store.appendEvent("verify.started", {
      card: "A-1",
      commit,
      round: 1,
      seq: 1,
      session: "ver-1",
    });
    store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description: TEXT,
      saved_at: 1,
    });
  }
  const file = join(home, "verdict.json");
  writeFileSync(file, JSON.stringify({ criteria }));
  let err = "";
  const run = () => {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_ID: "ver-1", DEVD_SESSION_SECRET: "s" },
      cwd: home,
      out: () => {},
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({}).factory,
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
      readStdin: async () => "",
    };
    return main(["pmv", "report", "--card", "A-1", "--file", file], deps);
  };
  expect(await run()).toBe(2);
  if (twice) expect(await run()).toBe(2);
  const blockers = store.listBlockers({ card: "A-1" });
  store.close();
  return { err, blockers };
}

test("a report for a card that has not landed opens one pmv.report-not-ready blocker, once", async () => {
  const { err, blockers } = await reportOf(false, [], true);
  expect(err).toContain("has not landed");
  const [b, ...rest] = blockers;
  expect(rest).toEqual([]);
  expect(b).toMatchObject({
    owner: "tl:p",
    cause: "pmv.report-not-ready",
    remedy_kind: "none",
    deadline_at: START + 30 * 60_000,
  });
});

test("a report that misses a criterion opens one pmv.report-invalid blocker", async () => {
  const { err, blockers } = await reportOf(true, []);
  expect(err).toContain("nothing stored");
  expect(blockers.map((b) => b.cause)).toEqual(["pmv.report-invalid"]);
});

test("a report whose cause no gap lists opens no blocker", async () => {
  const { err, blockers } = await reportOf(true, [
    {
      n: 1,
      verdict: "CANNOT_JUDGE",
      evidence: "no key",
      cause: { kind: "credential", resource: "unlisted-key" },
    },
    { n: 2, verdict: "PASS", evidence: "ran it: ok", command: "cmd", output: "out" },
  ]);
  expect(err).toContain("nothing stored");
  expect(blockers).toEqual([]);
});
