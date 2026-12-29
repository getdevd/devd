/** The stale-card move reads the card's real team and leaves a card that is already done. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type Connection } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);
const COMMIT = "b".repeat(40);
const TEAMS: Record<string, { id: string; name: string; type: string }[]> = {
  MOX: [
    { id: "mox-prog", name: "In Progress", type: "started" },
    { id: "mox-done", name: "Done", type: "completed" },
  ],
  AGX: [
    { id: "agx-prog", name: "In Progress", type: "started" },
    { id: "agx-done", name: "Done", type: "completed" },
  ],
};

/** `MOX-9` moved to team AGX and is now `AGX-2`, in `state`; Linear refuses a state of another team. */
function world(state: string, stage: "in_progress" | "done" = "in_progress") {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, "linear.key"), "k\n");
  const config = {
    claude_model: "claude-opus-5-5",
    machines: { hq: { slots: 1 } },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "MOX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/repo/p", connection: "c" } },
    linear: { key_file: join(home, "linear.key") },
  };
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const id = CardId.parse("MOX-9");
  store.appendEvent("card.landed", { card: "MOX-9", connection: "c" });
  store.recordLanding(id, COMMIT);
  store.appendEvent("card.finished", { card: "MOX-9", connection: "c", commit: COMMIT });
  store.recordPmvVerdict(
    {
      card_id: id,
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "ok" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("MOX-9"),
    title: "t",
    state_id: "mox-prog",
    state_name: "In Progress",
    url: "u",
    refreshed_at: 1,
  });
  // devd's own stage decides: a card the tracker shows Done is still moved if devd has not.
  store.setCardStage("MOX-9", "todo", stage, "seed");
  store.setWrittenStage("MOX-9", stage);
  const writes: string[] = [];
  const send = async (query: string, v: Record<string, unknown>): Promise<unknown> => {
    const op = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    const team = String(v.team ?? "");
    const issue = {
      identifier: "AGX-2",
      title: "t",
      url: "u",
      sortOrder: 1,
      priority: 0,
      state: Object.values(TEAMS)
        .flat()
        .find((s) => s.id === state),
      inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
    };
    if (op === "DevdStates") {
      return { teams: { nodes: [{ states: { nodes: TEAMS[team] ?? [] } }] } };
    }
    if (op === "DevdCard") {
      const comments = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      return { issue: { ...issue, description: "", comments } };
    }
    if (op === "DevdMove") {
      writes.push(String(v.state));
      if (!TEAMS.AGX?.some((s) => s.id === v.state)) throw new Error("State from a different team");
      return { issueUpdate: { success: true, issue: { ...issue, state: TEAMS.AGX?.[1] } } };
    }
    throw new Error(`unexpected request ${op}`);
  };
  const ctx = {
    config: Config.parse(config),
    env: { HOME: home },
    tracker: (_n: string, connection: Connection) => createLinearTracker(connection, send),
    store,
    failed: false,
    tally: {
      rows: 0,
      acted: 0,
      flags: 0,
      notices: 0,
      errors: 0,
      errorEvents: 0,
      unreachable: [],
      flagKeys: [],
    },
  };
  return { ctx, store, writes, home };
}

test("a card moved to another team gets a state of its real team", async () => {
  const { ctx, writes } = world("agx-prog");
  await finishLanded(ctx, clock, "p");
  expect(ctx.tally.errors).toBe(0);
  expect(writes).toEqual(["agx-done"]);
});

test("a card whose own stage is done is not moved again", async () => {
  const { ctx, writes } = world("agx-done", "done");
  await finishLanded(ctx, clock, "p");
  expect(ctx.tally.errors).toBe(0);
  expect(writes).toEqual([]);
});
