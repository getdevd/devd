import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { causeInvalidRefusal } from "../../../src/cli/pmv.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const COMMIT = "a".repeat(40);
const SECRET = "test-secret";
const IS_VERIFIER: true = true;
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n";

test("a report whose cause resource is not listed is sent back with the names and opens no blocker", async () => {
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
    session: "ver-1",
  });
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: TEXT,
    saved_at: 1,
  });
  const insert = (id: string, name: string, verifier: boolean) =>
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(SECRET),
      ...(verifier ? { verifier: IS_VERIFIER } : {}),
    });
  insert("eng-1", "eng:A-1", false);
  insert("ver-1", "ver:A-1", true);
  store.addGapResource("p", "test-environment", "hq");

  let err = "";
  const { factory } = fakeFactory({});
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_SESSION_ID: "ver-1", DEVD_SESSION_SECRET: SECRET },
    cwd: home,
    out: () => {},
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
    readStdin: async () =>
      JSON.stringify({
        criteria: [
          {
            n: 2,
            verdict: "CANNOT_JUDGE",
            evidence: "no host",
            cause: { kind: "test-environment", resource: "hq-host" },
          },
        ],
      }),
  };
  const code = await main(["pmv", "report-stdin", "--card", "A-1"], deps);
  expect(causeInvalidRefusal("x").cause).toBe("pmv.cause-invalid");
  expect(code).toBe(2);
  expect(err).toContain('resource "hq-host" is not listed for test-environment; listed: hq');
  expect(store.getPmvVerdict("A-1", COMMIT)).toBeNull();
  expect(store.eventsOfKind("blocker.opened")).toHaveLength(0);
  expect(store.listBlockers()).toHaveLength(0);
});
