/**
 * A failed landing check sends the card back to its Engineer. The Engineer of a card is
 * `eng:<card>` and its verifier `ver:<card>`. The real `devd tick` runs on a temporary home with a real
 * store: a running Engineer is left alone, a gone one resumes by its session id, and a card with
 * only a verifier row resumes nothing. Only the process start is a stub.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

/** A temporary home with a failed landing check and a gone verifier row; the Engineer varies. */
const CARD_TITLE = "T";
const CARD_TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n";

async function tick(engineer: "running" | "gone" | "none") {
  const home = tempDir();
  const repo = join(home, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "c" } },
      watchdog: { minutes: 0, idle_minutes: 0 },
    }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = addLiveTl(store, ["p"], NOW, new StubRunner());
  const row = (started_at: number, extra: { verifier?: true }) => {
    const id = crypto.randomUUID();
    store.insertSession({
      session_id: id,
      name: extra.verifier === true ? "ver:A-1" : "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at,
      ...extra,
    });
    runner.status_.set(id, "running");
    return id;
  };
  const ids = { engineer: "", verifier: "" };
  if (engineer !== "none") ids.engineer = row(1_000, {});
  ids.verifier = row(2_000, { verifier: true });
  const id = CardId.parse("A-1");
  store.recordMerge({ card_id: id, repo, merge_time: NOW - 1, card_class: "1-3" });
  store.appendEvent("card.landed", {
    card: "A-1",
    connection: "c",
    seq: 1,
    commit: COMMIT,
    repos: [],
  });
  store.recordLanding(id, COMMIT);
  store.recordPmvVerdict(
    {
      card_id: id,
      commit_sha: COMMIT,
      verdict: "FAIL",
      criteria: JSON.stringify([{ n: 2, verdict: "FAIL", evidence: "GET /health gave 500" }]),
    },
    USAGE,
  );
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: CARD_TITLE,
    description: CARD_TEXT,
    saved_at: 1,
  });
  specPass(store, "A-1", CARD_TEXT, CARD_TITLE);
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s-progress",
    state_name: "In Progress",
    url: "u",
    refreshed_at: NOW,
  });
  store.recordSessionExit(ids.verifier, "stop");
  runner.status_.set(ids.verifier, "stopped");
  if (engineer === "gone") {
    store.recordSessionExit(ids.engineer, null);
    runner.status_.set(ids.engineer, "stopped");
  }
  store.close();

  const fake = new FakeTracker(STATES);
  fake.put("A-1", "In Progress", CARD_TITLE, CARD_TEXT, { project: "p" });
  const { factory } = fakeFactory({ c: fake });
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  // Three passes: the old code recorded the refusal on each.
  // The one no-Engineer error makes the first pass of that case exit 1; no other pass fails.
  for (let pass = 0; pass < 3; pass++) {
    const code = await main(["tick"], deps);
    expect(code).toBe(engineer === "none" && pass === 0 ? 1 : 0);
  }
  const after = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!after.ok) throw new Error(after.error.kind);
  return { ids, runner, store: after.value };
}

test("a running Engineer row and a gone verifier row: no error, the Engineer is left alone", async () => {
  const { ids, runner, store } = await tick("running");
  expect(store.eventsOfKind("tick.error").map((e) => e.data.error)).toEqual([]);
  expect(store.getSession(ids.engineer)?.status).toBe("running");
  expect(runner.resumes).toEqual([]);
  store.close();
});

test("a gone Engineer row and a gone verifier row: the Engineer row resumes by its id", async () => {
  const { ids, runner, store } = await tick("gone");
  expect(store.eventsOfKind("tick.error").map((e) => e.data.error)).toEqual([]);
  expect(runner.resumes).toEqual([ids.engineer]);
  expect(store.getSession(ids.verifier)?.status).toBe("gone");
  store.close();
});

test("a gone verifier row and no Engineer row: nothing resumes, one no-Engineer error, no refusal", async () => {
  const { ids, runner, store } = await tick("none");
  expect(store.eventsOfKind("tick.error").map((e) => e.data.error)).toEqual([
    "A-1 has no Engineer session to send back to",
  ]);
  expect(runner.resumes).toEqual([]);
  expect(store.getSession(ids.verifier)?.status).toBe("gone");
  store.close();
});
