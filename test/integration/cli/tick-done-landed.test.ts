import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { LOCAL_SUPERVISION } from "../../../src/sessions/local-supervisor.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "sentinel-tick-key";
const ENV_KEY = "sentinel-env-key";
const COMMIT = "b".repeat(40);

function registerLocalSession(
  store: Store,
  home: string,
  card: string,
  session: string,
  verifier: boolean,
) {
  store.insertSession({
    session_id: session,
    name: verifier ? `verify:${session}` : `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: session,
    cwd: home,
    status: "running",
    started_at: 1,
    ...(verifier ? { verifier: true } : {}),
  });
  store.appendEvent(LOCAL_SUPERVISION, { session, card, project: "p" });
}

async function world(withKeyFile = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const keyFile = join(home, "linear.key");
  if (withKeyFile) writeFileSync(keyFile, `${KEY}\n`);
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
      projects: { p: { repo: "/repo/p", connection: "c" } },
      ...(withKeyFile ? { linear: { key_file: keyFile } } : {}),
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  function landing(
    card: string,
    supervised: boolean,
    reporter?: string,
    verdict: "PASS" | "CANNOT_JUDGE" = "PASS",
  ) {
    const id = CardId.parse(card);
    if (supervised) {
      store.recordLandingEvent(id, "c", COMMIT, null);
      store.saveCardText({
        card_id: LinearId.parse(card),
        connection: "c",
        title: "Add the thing",
        description:
          "## Acceptance criteria\n\nC1 | kind: e2e | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: it works on staging",
        saved_at: 1,
      });
      registerLocalSession(store, home, card, "build-A-1", false);
      registerLocalSession(store, home, card, "verify-A-1", true);
      store.appendEvent("verify.started", { card, session: "verify-A-1", commit: COMMIT, seq: 1 });
    } else {
      store.appendEvent("card.landed", { card, connection: "c" });
      store.recordLanding(id, COMMIT);
    }
    store.recordPmvVerdict(
      {
        card_id: id,
        commit_sha: COMMIT,
        verdict,
        criteria: JSON.stringify([{ n: 1, verdict, evidence: "ok" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      supervised ? 1 : undefined,
      reporter,
    );
  }

  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake it work.\n");
  const { factory, built } = fakeFactory({ c: fake });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const cli = async (argv: readonly string[]) => {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: ENV_KEY },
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
          spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
      },
    };
    return main(argv, deps);
  };
  return { landing, fake, built, store, cli, home };
}

test("the tick moves a landed card with a passed check to Done and posts one closeout", async () => {
  const { landing, fake, built, store, cli } = await world();
  landing("A-1", false);
  store.close();
  const tick = () => cli(["tick"]);
  expect(await tick()).toBe(0);
  expect(fake.cards.get("A-1")?.state.name).toBe("Done");
  expect(fake.comments).toHaveLength(1);
  expect(built.map((b) => b.apiKey)).toContain(KEY);
  const writes = () => fake.calls.filter((c) => c.op === "setState" || c.op === "comment").length;
  const before = writes();
  expect(await tick()).toBe(0);
  expect(writes()).toBe(before);
  expect(fake.comments).toHaveLength(1);
});

test("fleet tick leaves a locally supervised landing open", async () => {
  const { landing, fake, store, cli } = await world();
  landing("A-1", true, "verify-A-1");
  store.recordSessionExit("build-A-1", null);
  store.recordSessionExit("verify-A-1", null);
  store.close();

  expect(await cli(["tick"])).toBe(0);
  expect(fake.cards.get("A-1")?.state.name).toBe("In Review");
  expect(fake.comments).toHaveLength(0);
});

test("devd run closes only the selected landing after its supervised verifier passes", async () => {
  const { landing, fake, built, store, cli } = await world(false);
  landing("A-1", true, "verify-A-1");
  landing("A-2", false);
  store.setCardStage("A-1", "todo", "in_review", "test", { connection: "c" });
  store.setCardStage("A-2", "todo", "in_review", "test", { connection: "c" });
  store.close();
  fake.put("A-1", "In Progress", "Add the thing", "## Goal\n\nMake it work.\n");
  fake.put("A-2", "In Progress", "Another card", "## Goal\n\nLeave it pending.");
  const run = () => cli(["run", "A-1", "--project", "p"]);
  expect(await run()).toBe(0);
  expect(fake.cards.get("A-1")?.state.name).toBe("Done");
  expect(fake.cards.get("A-2")?.state.name).toBe("In Progress");
  expect(fake.calls.filter((call) => call.op === "setState").map((call) => call.stateId)).toEqual([
    "s-review",
    "s-done",
  ]);
  expect(built.map((b) => b.apiKey)).toContain(ENV_KEY);
  expect(await run()).toBe(0);
  expect(fake.comments).toHaveLength(1);
});

test("devd run leaves a supervised card open when the verdict has no verifier identity", async () => {
  const { landing, fake, store, cli } = await world();
  landing("A-1", true);
  store.close();
  expect(await cli(["run", "A-1", "--project", "p"])).toBe(1);
  expect(fake.cards.get("A-1")?.state.name).toBe("In Review");
  expect(fake.comments).toHaveLength(0);
});

test("devd run rejects a report from a supervised verifier not assigned to the landing", async () => {
  const { landing, fake, store, cli } = await world();
  registerLocalSession(store, "/repo/p", "A-1", "other-verifier", true);

  expect(() => landing("A-1", true, "other-verifier")).toThrow(
    "was not started for its newest landing",
  );
  store.close();
  expect(await cli(["run", "A-1", "--project", "p"])).toBe(0);
  expect(fake.cards.get("A-1")?.state.name).toBe("In Review");
  expect(fake.comments).toHaveLength(0);
});

test("devd run leaves a newer landing open after a prior landing passed", async () => {
  const { landing, fake, store, cli } = await world();
  landing("A-1", true, "verify-A-1");
  store.recordLandingEvent(CardId.parse("A-1"), "c", "a".repeat(40), null);
  store.close();
  await cli(["run", "A-1", "--project", "p"]);
  expect(fake.cards.get("A-1")?.state.name).toBe("In Review");
  expect(fake.comments).toHaveLength(0);
});

/** The blockers that say the criteria could not be judged, read from the file. */
function toldOf(home: string): string[] {
  const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
  try {
    return db
      .query<{ data: string }, []>(
        "SELECT data FROM events WHERE kind = 'blocker.opened' AND data LIKE '%criteria cannot be judged%'",
      )
      .all()
      .map((m) => m.data);
  } finally {
    db.close();
  }
}

test("a supervised CANNOT_JUDGE becomes one blocker and the card stays open", async () => {
  const { landing, fake, store, cli, home } = await world();
  landing("A-1", true, "verify-A-1", "CANNOT_JUDGE");
  store.recordSessionExit("build-A-1", null);
  store.recordSessionExit("verify-A-1", null);
  store.close();
  for (let i = 0; i < 2; i++) await cli(["run", "A-1", "--project", "p"]);
  expect(fake.cards.get("A-1")?.state.name).toBe("In Review");
  expect(fake.comments).toHaveLength(0);
  expect(toldOf(home)).toHaveLength(1);
});

test("a supervised CANNOT_JUDGE that a waiver covers finishes like a pass", async () => {
  const { landing, fake, store, cli } = await world();
  landing("A-1", true, "verify-A-1", "CANNOT_JUDGE");
  store.appendEvent("pmv.waived", {
    card: "A-1",
    commit: COMMIT,
    criterion: 1,
    reason: "cannot hold in staging",
    by: "tl",
  });
  store.close();
  expect(await cli(["run", "A-1", "--project", "p"])).toBe(0);
  expect(fake.cards.get("A-1")?.state.name).toBe("Done");
  expect(fake.comments).toHaveLength(1);
});

test("a second report after an accepted CANNOT_JUDGE is refused until a reopen starts a new verifier", async () => {
  const { landing, store } = await world();
  landing("A-1", true, "verify-A-1", "CANNOT_JUDGE");
  const usage = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
  const report = (verdict: "PASS" | "CANNOT_JUDGE", session: string) =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: COMMIT,
        verdict,
        criteria: JSON.stringify([{ n: 1, verdict, evidence: "again" }]),
      },
      usage,
      1,
      session,
    );
  expect(() => report("CANNOT_JUDGE", "verify-A-1")).toThrow("already reported CANNOT_JUDGE");
  expect(() => report("PASS", "verify-A-1")).toThrow("already reported CANNOT_JUDGE");
  expect(store.getPmvVerdict("A-1", COMMIT)?.criteria).toContain('"ok"');
  expect(store.cardEventsOfKind("A-1", "pmv.verdict")).toHaveLength(1);
  store.appendEvent("verify.reopened", { card: "A-1", reason: "deployed", by: "tl" });
  registerLocalSession(store, "/repo/p", "A-1", "verify-2", true);
  store.appendEvent("verify.started", { card: "A-1", session: "verify-2", commit: COMMIT, seq: 1 });
  expect(() => report("CANNOT_JUDGE", "verify-2")).not.toThrow();
  expect(store.cardEventsOfKind("A-1", "pmv.verdict")).toHaveLength(2);
  store.close();
});

test("a reopen needs no team lead notice, and the old verifier cannot report after it", async () => {
  const { landing, store, cli, home } = await world();
  landing("A-1", true, "verify-A-1", "CANNOT_JUDGE");
  store.recordSessionExit("build-A-1", null);
  store.close();
  const reopenEvents = () => {
    const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
    try {
      return db.query("SELECT id FROM events WHERE kind = 'verify.reopened'").all().length;
    } finally {
      db.close();
    }
  };
  // No notice is stored, and the reopen is recorded anyway.
  expect(toldOf(home)).toHaveLength(0);
  expect(await cli(["pmv", "reopen", "--card", "A-1", "--reason", "deployed"])).toBe(0);
  expect(reopenEvents()).toBe(1);
  expect(toldOf(home)).toHaveLength(0);
});

test("a verifier that started before a reopen may not report after it", async () => {
  const { landing, store } = await world();
  landing("A-1", true, "verify-A-1", "CANNOT_JUDGE");
  store.appendEvent("verify.reopened", { card: "A-1", reason: "deployed", by: "tl" });
  const usage = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
  const replace = () =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "late" }]),
      },
      usage,
      1,
      "verify-A-1",
    );
  expect(replace).toThrow("started before the card was reopened");
  expect(store.getPmvVerdict("A-1", COMMIT)?.verdict).toBe("CANNOT_JUDGE");
  store.close();
});

test("a waiver is refused until the CANNOT_JUDGE blocker is stored, then works", async () => {
  const { landing, store, cli, home } = await world();
  landing("A-1", true, "verify-A-1", "CANNOT_JUDGE");
  store.recordSessionExit("build-A-1", null);
  store.recordSessionExit("verify-A-1", null);
  store.close();
  const waive = () =>
    cli([
      "pmv",
      "waive",
      "--card",
      "A-1",
      "--criterion",
      "1",
      "--reason",
      "cannot hold",
      "--project",
      "p",
    ]);
  const waived = () => {
    const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
    try {
      return db.query("SELECT id FROM events WHERE kind = 'pmv.waived'").all().length;
    } finally {
      db.close();
    }
  };
  expect(await waive()).toBe(2);
  expect(waived()).toBe(0);
  // The tick opens the blocker; the waiver then works and the card is no longer left open.
  await cli(["run", "A-1", "--project", "p"]);
  expect(toldOf(home)).toHaveLength(1);
  expect(await waive()).toBe(0);
  expect(waived()).toBe(1);
});

test("the reopen records at once, with no notice stored for the report", async () => {
  const { landing, store } = await world();
  landing("A-1", true, "verify-A-1", "CANNOT_JUDGE");
  expect(store.reopenVerification("A-1", "deployed", "tl")).toBeNull();
  expect(store.cardEventsOfKind("A-1", "verify.reopened")).toHaveLength(1);
  expect(store.getPmvVerdict("A-1", COMMIT)?.verdict).toBe("CANNOT_JUDGE");
  store.close();
});
