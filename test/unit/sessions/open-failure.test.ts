/**
 * A card may land several times. A FAIL that a worker can fix keeps the Engineer, refuses
 * `devd done`, reopens admission and silences the notices until the Engineer is gone.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type CardRow, type PmvVerdictRow, Store } from "../../../src/core/store.ts";
import type * as acceptance from "../../../src/flow/acceptance.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { admit } from "../../../src/sessions/admit.ts";
import * as readiness from "../../../src/sessions/done-readiness.ts";
import { HQ_SSH, HqWorld, SESSION_ENV } from "../../helpers/hq-world.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const SHA = "a".repeat(40);
const SHA2 = "b".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: One.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: ~/p/two.txt | assert: host: hq; output: ~/p/two.txt\n";
const crit = (...fails: number[]) =>
  JSON.stringify(
    [1, 2].map((n) => ({ n, verdict: fails.includes(n) ? "FAIL" : "PASS", evidence: "e" })),
  );
const verdictRow = (verdict: "PASS" | "FAIL", criteria: string): PmvVerdictRow => ({
  card_id: CARD,
  commit_sha: SHA,
  verdict,
  criteria,
  at: 1,
});
type LandingState = acceptance.LandingState;

const openFailure: typeof readiness.openFailure = (...args) => {
  expect(readiness.openFailure).toBeDefined();
  return readiness.openFailure(...args);
};

const state = (over: Partial<LandingState> = {}): LandingState => ({
  commit: SHA,
  verdict: verdictRow("FAIL", crit(1)),
  waived: [],
  done: false,
  ...over,
});

const cardRow = (merge_time: number | null): CardRow => ({
  card_id: CARD,
  repo: "/r/r",
  card_class: null,
  spawn_time: 1,
  merge_time,
  wall_time_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
});

function open(clock: FakeClock = new FakeClock(1_000)) {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock };
}

function seed(
  s: Store,
  o: { commit?: string; verdict?: ["PASS" | "FAIL", string] | null; text?: string } = {},
) {
  const commit = o.commit ?? SHA;
  s.upsertCard(cardRow(1_000));
  s.appendEvent("card.landed", { card: "A-1", connection: "c" });
  s.recordLanding(CARD, commit);
  s.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: o.text ?? TEXT,
    saved_at: 1,
  });
  seedSpecState(s, "A-1", "PASS");
  const dflt: ["PASS" | "FAIL", string] = ["FAIL", crit(1)];
  const v = o.verdict === undefined ? dflt : o.verdict;
  if (v !== null)
    s.recordPmvVerdict({ card_id: CARD, commit_sha: commit, verdict: v[0], criteria: v[1] }, USAGE);
}

describe("openFailure", () => {
  test("true for a FAIL that no waiver covers; false in every other case", () => {
    expect(openFailure(state())).toBe(true);
    expect(openFailure(state({ verdict: null }))).toBe(false);
    expect(openFailure(state({ verdict: verdictRow("PASS", crit()) }))).toBe(false);
    expect(openFailure(state({ waived: [1] }))).toBe(false);
    // A criterion of any host is the Engineer's to fix after a FAIL.
    expect(openFailure(state({ verdict: verdictRow("FAIL", crit(2)) }))).toBe(true);
    const mixed = state({ verdict: verdictRow("FAIL", crit(1, 2)), waived: [1] });
    expect(openFailure(mixed)).toBe(true);
    expect(openFailure({ ...mixed, waived: [1, 2] })).toBe(false);
  });
});

/** A worker whose own store holds no verdict, over an HQ store with the facts. */
function worker(hq: (s: Store) => void, local?: (s: Store) => void) {
  const clock = new FakeClock(5_000);
  const world = new HqWorld(clock);
  world.store(hq);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", hq: HQ_SSH }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.upsertCard(cardRow(1_000));
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: TEXT,
    saved_at: 1,
  });
  seedSpecState(store, "A-1", "PASS");
  local?.(store);
  const unexpected = (): never => {
    throw new Error("a refused done starts no tracker, review or code host");
  };
  const done = async () => {
    let out = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, ...SESSION_ENV, DEVD_CARD: "A-1" },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        out += t;
      },
      which: () => null,
      tracker: unexpected,
      reviewer: unexpected,
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      codeHost: unexpected,
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
      transport: world,
    };
    return { code: await main(["done", "--card", "A-1"], deps), out };
  };
  return { world, store, done };
}

describe("devd done on a worker reads HQ's facts", () => {
  const failOnHq = (s: Store, text = SHA) => {
    seed(s, { commit: text, verdict: ["FAIL", crit(1)] });
  };

  test("an HQ FAIL refuses with nothing changed, though the worker holds no verdict", async () => {
    const w = worker(failOnHq);
    const res = await w.done();
    expect(res.code).toBe(1);
    expect(res.out).toContain("criteria 1");
    const kinds = w.store.cardEvents("A-1").map((e) => e.kind);
    expect(kinds).not.toContain("card.held");
    expect(kinds).not.toContain("card.done");
  });

  test("a card.done of landing 1 on the worker does not finish landing 2", async () => {
    const w = worker(
      (s) => failOnHq(s, SHA2),
      (s) => s.appendEvent("card.done", { card: "A-1", session: null }),
    );
    const res = await w.done();
    expect(res.code).toBe(1);
    expect(res.out).toContain("criteria 1");
  });
});

describe("devd done on HQ", () => {
  async function run(verdict: ["PASS" | "FAIL", string] | null) {
    const { store, clock } = open();
    seed(store, { verdict });
    const home = tempDir();
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
    store.close();
    const dbPath = join(home, ".devd", "devd.db");
    const reopened = Store.open(dbPath, clock);
    if (!reopened.ok) throw new Error(reopened.error.kind);
    seed(reopened.value, { verdict });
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
    const kinds = reopened.value.cardEvents("A-1").map((e) => e.kind);
    return { code, kinds };
  }

  test("an open failure is refused and appends nothing", async () => {
    const r = await run(["FAIL", crit(1)]);
    expect(r.code).toBe(1);
    expect(r.kinds).not.toContain("card.done");
    expect(r.kinds).not.toContain("card.held");
  });

  test("no verdict with only a verifier criterion open is done; a PASS is done", async () => {
    const none = (await run(null)).kinds;
    expect(none).toContain("card.done");
    expect(none).not.toContain("card.held");
    expect((await run(["PASS", crit()])).kinds).toContain("card.done");
  });
});

describe("a card.done of an earlier landing", () => {
  test("hasCardDone counts only a card.done above the newest card.landed", () => {
    const { store } = open();
    store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    store.recordLanding(CARD, SHA);
    store.appendEvent("card.done", { card: "A-1", session: null });
    expect(store.hasCardDone("A-1")).toBe(true);
    store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    expect(store.hasCardDone("A-1")).toBe(false);
    store.appendEvent("card.done", { card: "A-1", session: null });
    expect(store.hasCardDone("A-1")).toBe(true);
  });

  test("admission treats a second landing with an open failure as an open card", () => {
    const { store } = open();
    store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    store.appendEvent("card.done", { card: "A-1", session: null });
    seed(store, { commit: SHA2, verdict: ["FAIL", crit(1)] });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      state_id: "In Review",
      state_name: "In Review",
      title: "t",
      url: "",
      refreshed_at: 1,
    });
    expect(store.hasCardDone("A-1")).toBe(false);
    expect(admit("resume", { role: "engineer", card_id: "A-1" }, { store })).toBeNull();
  });

  test("with the card.done after landing 2, admission refuses as on main", () => {
    const { store } = open();
    store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    seed(store, { commit: SHA2, verdict: ["FAIL", crit(1)] });
    store.appendEvent("card.done", { card: "A-1", session: null });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      state_id: "In Review",
      state_name: "In Review",
      title: "t",
      url: "",
      refreshed_at: 1,
    });
    expect(store.hasCardDone("A-1")).toBe(true);
    expect(admit("resume", { role: "engineer", card_id: "A-1" }, { store })).not.toBeNull();
  });
});

describe("admission of a landed card cached In Review", () => {
  const cache = (store: Store, name: string) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      state_id: name,
      state_name: name,
      title: "t",
      url: "",
      refreshed_at: 1,
    });
  const run = (store: Store) => admit("resume", { role: "engineer", card_id: "A-1" }, { store });

  test("an open failure admits; a PASS and a Done card are refused", () => {
    const { store } = open();
    seed(store, { verdict: ["FAIL", crit(1)] });
    cache(store, "In Review");
    expect(run(store)).toBeNull();
    store.recordPmvVerdict(
      { card_id: CARD, commit_sha: SHA, verdict: "PASS", criteria: crit() },
      USAGE,
    );
    expect(run(store)).toContain("after landing");
    store.recordPmvVerdict(
      { card_id: CARD, commit_sha: SHA, verdict: "FAIL", criteria: crit(1) },
      USAGE,
    );
    cache(store, "Done");
    expect(run(store)).not.toBeNull();
  });
});
