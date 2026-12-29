/**
 * A tick pass reads the card events, the sessions and the blockers of the store once: the number
 * of store queries does not grow with the cards.
 * Command: bun test test/integration/tick/pass-store-reads.test.ts
 */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import * as storeModule from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { runnerForPlatform } from "../../../src/sessions/macos/runner.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const SHA = "c1".padEnd(40, "0");

/** The store queries counted so far; none when the store counts none. */
const queryCounts = (): ReadonlyMap<string, number> =>
  "storeQueryCounts" in storeModule ? storeModule.storeQueryCounts() : new Map();

/** The store queries of the three reads that a pass makes once, and those that read a whole table. */
const PASS_READS: readonly string[] = [
  "cardEventsOfKind:whole",
  "getSession",
  "listBlockers",
  ...["getSession", "listBlockers"].flatMap((m) => [`${m}:whole`, `${m}:guarded`, `${m}:live`]),
];

/**
 * A real tick pass over a store with `landed` landed cards (each Done, with its closeout and an
 * ended session), 20 blockers, a landed card with no closeout, a landed card with no landing
 * state and a card in Todo that the pass refuses and sends back to Backlog.
 */
export async function openPassStoreWorld(landed: number) {
  const dir = tempDir("devd-pass-store-");
  const clock = new FakeClock(NOW);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const home = join(dir, ".devd");
  mkdirSync(home, { recursive: true });
  const trackerFile = join(dir, "tracker.json");
  const card = (id: string, state: string) => ({
    id,
    title: id,
    state,
    description: "## Goal\n\nx\n",
  });
  const cards = [
    ...Array.from({ length: landed }, (_, i) => card(`R-${100 + i}`, "Done")),
    card("R-1", "In Progress"),
    card("R-2", "In Progress"),
    card("R-3", "Todo"),
  ];
  writeFileSync(
    trackerFile,
    JSON.stringify({
      id_prefix: "R",
      states: [
        { id: "s-back", name: "Backlog" },
        { id: "s-todo", name: "Todo" },
        { id: "s-prog", name: "In Progress" },
        { id: "s-review", name: "In Review" },
        { id: "s-done", name: "Done", type: "completed" },
      ],
      cards,
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      projects: { p: { repo, connection: "c", teams: ["R"] } },
      machines: { hq: { slots: 4 } },
      claude_model: "m",
      connections: {
        c: {
          kind: "file",
          file: trackerFile,
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
    }),
  );
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
  const deps: CliDeps = {
    clock,
    env: childEnv(dir, {}),
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: trackerByKind(() => {
      throw new Error("never");
    }, clock),
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: runnerForPlatform(process.platform),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) throw new Error(opened.error);
  const life = opened.value;
  const { store } = life;
  for (let i = 0; i < landed; i++) {
    const id = `R-${100 + i}`;
    store.recordLandingEvent(CardId.parse(id), "c", SHA, null);
    store.claimCloseout(id, "c", "What: x. Why: y. How: z. Next: none.");
    store.markCloseoutPosted(id, "c");
    store.appendEvent("card.done", { card: id });
    store.insertSession({
      session_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: `devd-session-${i}`,
      cwd: repo,
      status: "gone",
      started_at: NOW - 60 * MINUTE,
    });
  }
  // A landed card with no closeout, and a landed card that no landing state follows.
  store.recordLandingEvent(CardId.parse("R-1"), "c", SHA, null);
  store.appendEvent("card.landed", { card: "R-2", connection: "c", seq: 1, commit: SHA });
  for (let i = 0; i < 20; i++)
    store.openBlocker({
      card: `R-${100 + i}`,
      project: "p",
      cause: `cause-${i}`,
      detail: "d",
      remedy_kind: "config",
      remedy: "r",
      recheck: JSON.stringify({ kind: "holder-answer" }),
      stage: "todo",
      fixture: false,
      kind: "card",
      holder: "tl:p",
    });
  clock.advance(31 * MINUTE);
  return {
    store,
    life,
    clock,
    /** One real pass; the store queries of the three reads it made, by method. */
    async pass() {
      const before = new Map(queryCounts());
      const result = await tickPass(deps, loaded.value, life, main);
      const queries = Object.fromEntries(
        PASS_READS.map((m) => [m, (queryCounts().get(m) ?? 0) - (before.get(m) ?? 0)]),
      );
      return { result, queries };
    },
    close: () => store.close(),
  };
}

async function onePass(landed: number) {
  const world = await openPassStoreWorld(landed);
  try {
    const { result, queries } = await world.pass();
    expect(result.kind).toBe("ran");
    const { store } = world;
    // No step was skipped.
    const flagged = store.eventsOfKind("tick.flag").some((e) => e.data.card === "R-1");
    const adopted = store.landedCardsToAdopt().some((c) => c.card === "R-2");
    const sentBack = store.cardStage("R-3") === "backlog";
    return { queries, flagged, adopted, sentBack };
  } finally {
    world.close();
  }
}

test("the store queries of a pass do not grow with the cards", async () => {
  const small = await onePass(200);
  const large = await onePass(400);
  for (const r of [small, large]) {
    expect(r.flagged).toBe(true);
    expect(r.adopted).toBe(false);
    expect(r.sentBack).toBe(true);
    // No whole read of the card events: a lookup of one card and kind goes through its index (D2).
    // One whole read of the others; the rest are the reads that a transaction guards (D3) and the
    // batched re-read of the rows that a write of the pass touched.
    expect(r.queries["cardEventsOfKind:whole"] ?? 0).toBe(0);
    expect(r.queries["getSession:whole"]).toBe(1);
    expect(r.queries["listBlockers:whole"]).toBe(1);
    // No per-card query outside a transaction: a direct read is one that a transaction guards.
    expect(r.queries["getSession:live"]).toBe(0);
    expect(r.queries["listBlockers:live"]).toBe(0);
  }
  expect(large.queries).toEqual(small.queries);
}, 120_000);
