/** A move sends a state of the card's own team, also when the project does not list that team. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { moveCard, type OpenConnection } from "../../../src/trackers/cards.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);
// One team listed (the connection's own); the card below belongs to another team.
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "FRX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

type St = { id: string; name: string; type: string };
const TEAMS: Record<string, St[]> = {
  FRX: [
    { id: "frx-todo", name: "Todo", type: "unstarted" },
    { id: "frx-prog", name: "In Progress", type: "started" },
    { id: "frx-rev", name: "In Review", type: "started" },
    { id: "frx-done", name: "Done", type: "completed" },
  ],
  AGX: [
    { id: "agx-todo", name: "Queued", type: "unstarted" },
    { id: "agx-prog", name: "Working", type: "started" },
    { id: "agx-rev", name: "Reviewing", type: "started" },
    { id: "agx-done", name: "Shipped", type: "completed" },
  ],
  XYZ: [{ id: "xyz-prog", name: "Doing", type: "started" }],
  NAM: [
    { id: "nam-prog", name: "In Progress", type: "started" },
    { id: "nam-done", name: "Done", type: "completed" },
  ],
};

/** Linear refuses a state that belongs to a team other than the card's. */
function refuseOtherTeam(team: string, stateId: string | undefined): void {
  if (!TEAMS[team]?.some((st) => st.id === stateId)) throw new Error("State from a different team");
}

function rig(
  cards: Record<string, { team: string; state: string }>,
  redirects: Record<string, string> = {},
) {
  const sent: {
    op: string;
    v: Record<string, unknown> & { team?: string; id?: string; state?: string };
  }[] = [];
  const all = Object.values(TEAMS).flat();
  const issue = (id: string) => {
    const c = cards[id];
    const state = all.find((s) => s.id === c?.state);
    return {
      identifier: id,
      title: "t",
      url: "u",
      sortOrder: 1,
      priority: 0,
      state,
      inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
    };
  };
  const send = async (
    query: string,
    v: Record<string, unknown> & { team?: string; id?: string; state?: string },
  ): Promise<unknown> => {
    const op = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    sent.push({ op, v });
    if (op === "DevdStates") {
      return { teams: { nodes: [{ states: { nodes: TEAMS[v.team ?? ""] } }] } };
    }
    if (op === "DevdCard") {
      const comments = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      return {
        issue: { ...issue(redirects[v.id ?? ""] ?? v.id ?? ""), description: "", comments },
      };
    }
    if (op === "DevdMove") {
      const id = redirects[v.id ?? ""] ?? v.id ?? "";
      const team = cards[id]?.team ?? "";
      refuseOtherTeam(team, v.state);
      cards[id] = { team, state: v.state ?? "" };
      return { issueUpdate: { success: true, issue: issue(id) } };
    }
    throw new Error(`unexpected request ${op}`);
  };
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const open: OpenConnection = {
    name: "c",
    connection,
    tracker: createLinearTracker(connection, send),
    redact: (t) => t,
  };
  const moves = () => sent.filter((s) => s.op === "DevdMove").map((s) => s.v.state);
  return { open, cache: { store: opened.value, clock }, moves };
}

describe("a move uses a state of the card's own team", () => {
  test("a card of an unlisted team gets that team's state by type when its name differs", async () => {
    const r = rig({ "AGX-1": { team: "AGX", state: "agx-todo" } });
    const a = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "in_progress");
    expect(a.ok).toBe(true);
    const b = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "in_review");
    expect(b.ok).toBe(true);
    const c = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "done");
    expect(c.ok).toBe(true);
    expect(r.moves()).toEqual(["agx-prog", "agx-rev", "agx-done"]);
  });

  test("a card of an unlisted team gets the state of the name the connection uses", async () => {
    const r = rig({ "NAM-1": { team: "NAM", state: "nam-prog" } });
    await moveCard(r.cache, r.open, LinearId.parse("NAM-1"), "done");
    expect(r.moves()).toEqual(["nam-done"]);
  });

  test("a card of the connection's team sends the same state as before", async () => {
    const r = rig({ "FRX-1": { team: "FRX", state: "frx-todo" } });
    const a = await moveCard(r.cache, r.open, LinearId.parse("FRX-1"), "in_progress");
    expect(a.ok && a.value.state).toBe("In Progress");
    expect(r.moves()).toEqual(["frx-prog"]);
  });

  test("with no state of that name or type the move fails naming the team and the state, and writes nothing", async () => {
    const r = rig({ "AGX-1": { team: "AGX", state: "agx-todo" } });
    const res = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "canceled");
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain('"team":"AGX"');
    expect(JSON.stringify(res)).toContain("Canceled");
    expect(r.moves()).toEqual([]);
  });

  test("a card moved to another team that keeps its old id gets its current team's state", async () => {
    // The old id names the connection's team (FRX); the card now lives in AGX.
    const r = rig({ "AGX-1": { team: "AGX", state: "agx-todo" } }, { "FRX-9": "AGX-1" });
    const res = await moveCard(r.cache, r.open, LinearId.parse("FRX-9"), "in_review");
    expect(res.ok).toBe(true);
    expect(r.moves().at(-1)).toBe("agx-rev");
  });

  test("a moved card whose current team has no such state fails naming that team and the state", async () => {
    const r = rig({ "XYZ-1": { team: "XYZ", state: "xyz-prog" } }, { "FRX-9": "XYZ-1" });
    const res = await moveCard(r.cache, r.open, LinearId.parse("FRX-9"), "done");
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain('"team":"XYZ"');
    expect(JSON.stringify(res)).toContain("Done");
  });
});
