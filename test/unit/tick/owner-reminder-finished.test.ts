/** The owner reminder leaves out a request whose cards are all Done or Canceled, by short id or full key. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { finishedOwnerRequests } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { openOwnerRequests, remindEmOfOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const config = Config.parse({
  connections: {
    hq: {
      kind: "linear",
      workspace: "lower-workspace",
      team: "AGX",
      api_key_env: "K",
      states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
    other: {
      kind: "linear",
      workspace: "acmeco",
      team: "AGX",
      api_key_env: "K2",
      states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: {},
});

beforeEach(() => setBareIdCompat(false));
afterEach(() => setBareIdCompat(true));

function world() {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const raw = new Database(path);
  // Tracker rows hold short ids; card states hold full keys, as on HQ.
  const card = (
    connection: string,
    ns: string,
    id: string,
    stage: "done" | "canceled" | "todo",
  ) => {
    store.upsertTrackerCard({
      connection,
      linear_id: LinearId.parse(id),
      title: "t",
      state_id: "s",
      state_name: stage,
      url: "u",
      refreshed_at: NOW,
    });
    // As on HQ: the stage is stored under the full key, never under the short id.
    raw.run("DELETE FROM card_stage WHERE card = ?", [id]);
    if (stage !== "todo")
      raw.run("INSERT INTO card_stage (card, stage, seq, set_at) VALUES (?, ?, 1, ?)", [
        `${ns}_${id}`,
        stage,
        NOW,
      ]);
  };
  card("hq", "lower-workspace", "AGX-1", "done");
  card("hq", "lower-workspace", "AGX-2", "canceled");
  card("hq", "lower-workspace", "AGX-3", "todo");
  card("hq", "lower-workspace", "AGX-5", "todo");
  card("other", "acmeco", "AGX-5", "done");
  store.insertSession({
    session_id: "em-1",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "em-1",
    cwd: "/w",
    status: "running",
    started_at: NOW - 5 * HOUR,
  });
  const notice = (text: string): number => {
    const id = store.addDevdMessage({
      kind: "owner-reminder",
      type: "message",
      from: "tick",
      to: "em",
      text,
    });
    store.appendEvent("owner.push-class", { message: id, class: "BLOCKED" });
    return id;
  };
  return { store, notice, raw };
}

describe("owner reminder and finished cards", () => {
  test("leaves out finished requests, lists the others", () => {
    const { store, notice, raw } = world();
    const gone = [
      notice("BLOCKED lower-workspace_AGX-1 landed with no verifier"),
      notice("BLOCKED AGX-2 stuck"),
      notice("BLOCKED lower-workspace_AGX-1 and AGX-2 stuck"),
    ];
    const kept = [
      notice("BLOCKED lower-workspace_AGX-3 stuck"),
      notice("BLOCKED lower-workspace_AGX-1 and lower-workspace_AGX-3 stuck"),
      notice("BLOCKED nothing about a card"),
      notice("BLOCKED lower-workspace_AGX-5 stuck"),
    ];
    const ids = openOwnerRequests(store, config).map((m) => m.id);
    for (const id of gone) expect(ids).not.toContain(id);
    for (const id of kept) expect(ids).toContain(id);
    raw.run(
      "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('ask', 'tl:p', 'owner', ?, ?)",
      ["BLOCKED lower-workspace_AGX-1 landed with no verifier", NOW],
    );
    const toOwner = Number(
      raw.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()?.id ?? 0,
    );
    const digest = finishedOwnerRequests(store, config).map((m) => m.id);
    expect(digest).toContain(toOwner);
  });

  test("sends no reminder when only finished requests are open", () => {
    const { store, notice } = world();
    notice("BLOCKED lower-workspace_AGX-1 landed with no verifier");
    expect(remindEmOfOwnerRequests(store, config, NOW + 2 * HOUR)).toBeNull();
  });
});
