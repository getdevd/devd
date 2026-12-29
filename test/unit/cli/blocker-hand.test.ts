/** `devd blocker hand`: the owner or the EM moves a blocker held by the owner to the EM. */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

type SessionInput = Parameters<Store["insertSession"]>[0];
const clock = new FakeClock(1_800_000_000_000);
const as = (id: string) => ({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });
const ids = {
  tlP: "00000000-0000-4000-8000-0000000000a1",
  em: "00000000-0000-4000-8000-0000000000a3",
  eng: "00000000-0000-4000-8000-0000000000a4",
  ops: "00000000-0000-4000-8000-0000000000a6",
};

function world() {
  const repoP = tempDir();
  const home = homeWith({
    operator: { enabled: true },
    chief_of_staff: { alone: false },
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K1",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
      },
    },
    projects: {
      p: { repo: repoP, connection: "one" },
    },
  });
  mkdirSync(join(home, ".devd", "locks"));
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const add = (
    id: string,
    role: SessionInput["role"],
    name: string,
    project: string | null,
    extra: { card_id?: string; verifier?: true } = {},
  ) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
      ...extra,
    });
  add(ids.tlP, "tl", "tl:p", "p");
  add(ids.em, "em", "em", null);
  add(ids.ops, "operator", "ops", null);
  add(ids.eng, "engineer", "eng:A-1", "p", { card_id: "A-1" });
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
    { id: "canceled", name: "Canceled", type: "canceled" },
  ]);
  fake.put("A-1", "Doing", "one", "old");
  const { factory } = fakeFactory({ one: fake });
  const blocker = openBlocker(store, {
    card: "A-1",
    project: "p",
    cause: "spec-review.origin",
    detail: "d",
    remedy: { kind: "card-edit", text: "remove x" },
    check: { kind: "holder-answer" },
  }).blocker;
  const cli = (argv: string[], who: string | null, extra: Record<string, string> = {}) =>
    run(argv, {
      home,
      clock,
      env: { K1: "key", ...(who === null ? {} : as(who)), ...extra },
      tracker: factory,
    });
  return { home, store, fake, blocker, cli, dbPath };
}

function heldByOwner(w: ReturnType<typeof world>, state = "open"): string {
  const b = openBlocker(w.store, {
    card: "A-2",
    project: "p",
    cause: `spec-review.other${Math.random()}`,
    detail: "d",
    remedy: { kind: "card-edit", text: "remove x" },
    check: { kind: "holder-answer" },
  }).blocker;
  const db = new Database(w.dbPath);
  db.query("UPDATE blockers SET owner = 'owner' WHERE id = ?").run(b.id);
  db.close();
  if (state === "closed") w.store.closeBlocker(b.id, "gone", "card-ended");
  return String(b.id);
}

function readBack(w: ReturnType<typeof world>, id: string) {
  const db = new Database(w.dbPath, { readonly: true });
  const row = db
    .query<{ owner: string }, [number]>("SELECT owner FROM blockers WHERE id = ?")
    .get(Number(id));
  const events = db
    .query<{ data: string }, []>("SELECT data FROM events WHERE kind = 'blocker.handed'")
    .all()
    .map((e) => JSON.parse(e.data));
  db.close();
  return { owner: row?.owner, events };
}

describe("devd blocker hand", () => {
  test("the EM hands a blocker, then answers it; the second hand is refused", async () => {
    const w = world();
    const id = heldByOwner(w);
    const done = await w.cli(["blocker", "hand", id, "--reason", "owner said so"], ids.ops);
    expect(done.code).toBe(0);
    const after = readBack(w, id);
    expect(after.owner).toBe("em");
    expect(after.events).toHaveLength(1);
    expect(after.events[0]).toMatchObject({ reason: "owner said so", caller: "em" });
    const again = await w.cli(["blocker", "hand", id, "--reason", "twice"], ids.ops);
    expect(again.code).not.toBe(0);
    expect(readBack(w, id).events).toHaveLength(1);
    expect((await w.cli(["blocker", "answer", id, "--text", "ok"], ids.ops)).code).toBe(0);
  });

  test("the owner hands a blocker and the event names the owner", async () => {
    const w = world();
    const id = heldByOwner(w);
    expect((await w.cli(["blocker", "hand", id, "--reason", "r"], null)).code).toBe(0);
    const after = readBack(w, id);
    expect(after.owner).toBe("em");
    expect(after.events[0]).toMatchObject({ caller: "owner", reason: "r" });
  });

  test("a TL, an Engineer and the chief of staff are refused", async () => {
    const w = world();
    const id = heldByOwner(w);
    for (const who of [ids.tlP, ids.eng, ids.em]) {
      expect((await w.cli(["blocker", "hand", id, "--reason", "r"], who)).code).not.toBe(0);
    }
    expect(readBack(w, id)).toEqual({ owner: "owner", events: [] });
  });

  test("a blocker held by the EM or closed is refused", async () => {
    const w = world();
    const held = String(w.blocker.id);
    const closed = heldByOwner(w, "closed");
    expect((await w.cli(["blocker", "hand", held, "--reason", "r"], ids.ops)).code).not.toBe(0);
    expect((await w.cli(["blocker", "hand", closed, "--reason", "r"], ids.ops)).code).not.toBe(0);
    expect(readBack(w, closed).owner).toBe("owner");
    expect(readBack(w, held).events).toEqual([]);
  });
});
