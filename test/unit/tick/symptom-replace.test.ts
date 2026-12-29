/** `devd symptom replace` swaps the stored query of a Done card; the next symptom pass reads it. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store, type SymptomExec } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;
/** A query with the marker stands for one that runs past the limit (the pass does not spawn). */
const SLOW = "select count(*) + $now * 0 from events where at < 4000000000000";
const SLOW_PASS = `${SLOW} and kind = 'sym.x'`;
const FAST = "select count(*) from events where kind = 'sym.x' and at >= $now - 7200000";
const FIXED = "select 1 + 0 * $now";
const text = (query: string) =>
  `## Why\n\nClass of failure: a thing.\n\n## Symptom\n\nquery: \`${query}\`\ntoday: 5\n`;

/** In process, on a read-only connection; the marker stands for a kill at the limit. */
const inProcess: SymptomExec = async (path, query, now) => {
  if (query.includes("4000000000000")) return { out: "", errText: "", code: null, killed: true };
  try {
    const db = new Database(path, { readonly: true });
    const rows = db.query(query).all({ $now: now });
    db.close();
    return {
      out: JSON.stringify(
        rows.map((r) => Object.values(z.record(z.string(), z.unknown()).parse(r))),
      ),
      errText: "",
      code: 0,
      killed: false,
    };
  } catch (e) {
    return { out: "", errText: String(e), code: 1, killed: false };
  }
};

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.symptomExec = inProcess;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const ctx = (): TickCtx => {
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
    return {
      config,
      env: { K: "k" },
      tracker: factory,
      store,
      unlocked: (body) => body(),
      lockLost: null,
      life: { store, clock, runner: new StubRunner(), lockDir: home, rolesDir: home },
      version: "0",
      seams: {
        scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
        raiseCap: never,
        spawn: never,
        worker: { live: never, stopUnit: never },
      },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
  };
  const pass = async () => {
    const mod = await import("../../../src/tick/rules.ts");
    await tickProject("p", ctx(), mod.produceRules);
  };
  const land = (card: string, query: string, state = "Done") => {
    fake.put(card, state, "fix", "", { project: "p" });
    store.saveCardText({
      card_id: card,
      connection: "c",
      title: "fix",
      description: text(query),
      saved_at: clock.now(),
    });
    store.appendEvent("card.landed", { card, connection: "c", commit: COMMIT });
    store.recordLanding(CardId.parse(card), COMMIT);
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(card),
        commit_sha: COMMIT,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
  };
  async function replace(card: string, query: string, reason = "the stored query is slow") {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, K: "k" },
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
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const argv = [
      "replace",
      "--card",
      card,
      "--query",
      query,
      "--reason",
      reason,
      "--project",
      "p",
    ];
    // The module is loaded by name so that a build without the verb fails by assertion.
    const mod: {
      symptomWith?: (a: string[], d: CliDeps, e: SymptomExec) => Promise<number>;
    } = await import("../../../src/cli/symptom.ts").catch(() => ({}));
    const code =
      mod.symptomWith === undefined
        ? await main(["symptom", ...argv], deps)
        : await mod.symptomWith(argv, deps, inProcess);
    return { code, out, err };
  }
  const kinds = (k: string) => store.eventsOfKind(k);
  const blockers = () => store.listBlockers({ all: true });
  const unreadable = () => blockers().filter((b) => b.cause.startsWith("symptom-unreadable"));
  return { clock, store, fake, pass, land, replace, kinds, blockers, unreadable };
}

test("a slow stored query is replaced: a new baseline, then a check that compares numbers", async () => {
  const r = rig();
  for (let i = 0; i < 2; i++) r.store.appendEvent("sym.x", {});
  r.land("A-1", SLOW_PASS);
  await r.pass();
  expect(r.kinds("card.symptom-read").map((e) => e.data.before)).toEqual([null]);
  r.clock.advance(25 * HOUR);
  await r.pass();
  expect(r.unreadable().filter((b) => b.state !== "closed")).toHaveLength(1);

  for (let i = 0; i < 2; i++) r.store.appendEvent("sym.x", {});
  const res = await r.replace("A-1", FAST);
  const out = process.env.SYMPTOM_REPLACE_OUT ?? join(tempDir(), "out.txt");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `exit ${res.code}\n${res.out}${res.err}`);
  expect(res.code).toBe(0);
  expect(res.out).toMatch(/read \d+/);
  const replaced = r.kinds("card.symptom-replaced");
  expect(replaced).toHaveLength(1);
  expect(replaced[0]?.data).toMatchObject({ query: FAST, reason: "the stored query is slow" });
  expect(r.unreadable().filter((b) => b.state !== "closed")).toHaveLength(0);
  const reads = r.kinds("card.symptom-read");
  expect(reads).toHaveLength(2);
  expect(reads[1]?.data.query).toBe(FAST);
  expect(typeof reads[1]?.data.before).toBe("number");

  await r.pass();
  expect(r.kinds("card.symptom-checked")).toHaveLength(1);
  expect(r.unreadable().filter((b) => b.state !== "closed")).toHaveLength(0);
  r.clock.advance(25 * HOUR);
  await r.pass();
  const checked = r.kinds("card.symptom-checked");
  expect(checked.map((e) => e.data.result)).toEqual(["unreadable", "fell"]);
  expect(checked[1]?.data).toMatchObject({ after: 0 });
  expect(typeof checked[1]?.data.before).toBe("number");
  expect(r.unreadable().filter((b) => b.state !== "closed")).toHaveLength(0);
});

test("a landing with a number keeps its baseline and is checked with the new query", async () => {
  const r = rig();
  for (let i = 0; i < 2; i++) r.store.appendEvent("sym.x", {});
  r.land("A-1", FAST);
  await r.pass();
  expect(r.kinds("card.symptom-read").map((e) => e.data.before)).toEqual([2]);
  const res = await r.replace("A-1", FIXED);
  expect(res.code).toBe(0);
  expect(r.kinds("card.symptom-replaced")).toHaveLength(1);
  expect(r.kinds("card.symptom-read")).toHaveLength(1);
  r.clock.advance(25 * HOUR);
  await r.pass();
  const checked = r.kinds("card.symptom-checked");
  expect(checked).toHaveLength(1);
  expect(checked[0]?.data).toMatchObject({ before: 2, after: 1, result: "fell" });
});

test("a landing already checked is not read again", async () => {
  const r = rig();
  r.store.appendEvent("sym.x", {});
  r.land("A-1", FAST);
  await r.pass();
  r.clock.advance(25 * HOUR);
  await r.pass();
  expect(r.kinds("card.symptom-checked")).toHaveLength(1);
  const res = await r.replace("A-1", FIXED);
  expect(res.code).toBe(0);
  expect(r.kinds("card.symptom-read")).toHaveLength(1);
  expect(r.kinds("card.symptom-replaced")).toHaveLength(1);
});

test("a failing query, a result of 0 and a card that is not Done are refused", async () => {
  const r = rig();
  r.store.appendEvent("sym.x", {});
  r.land("A-1", FAST);
  r.land("A-2", FAST, "Todo");
  const bad = await r.replace("A-1", "select nope from nowhere where $now > 0");
  expect(bad.code).not.toBe(0);
  const zero = await r.replace("A-1", "select 0 * $now");
  expect(zero.code).not.toBe(0);
  const open = await r.replace("A-2", FIXED);
  expect(open.code).not.toBe(0);
  expect(open.err).toContain("not Done");
  expect(r.kinds("card.symptom-replaced")).toHaveLength(0);
});

test("a query that runs past the limit is refused", async () => {
  const r = rig();
  r.land("A-1", FAST);
  const slow = await r.replace(
    "A-1",
    "with r(n) as (select 1 union all select n + 1 from r where n < 4000000000000) select count(*) + $now * 0 from r",
  );
  expect(slow.code).not.toBe(0);
  expect(slow.err).toContain("5000 ms");
  expect(r.kinds("card.symptom-replaced")).toHaveLength(0);
}, 20_000);

test("a fast positive query that has no time window is accepted", async () => {
  const r = rig();
  r.land("A-1", FAST);
  const res = await r.replace("A-1", "select 3");
  expect(res.code).toBe(0);
  expect(r.kinds("card.symptom-replaced")[0]?.data).toMatchObject({ query: "select 3", number: 3 });
});
