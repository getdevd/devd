import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = {
  ready: "Queued",
  in_progress: "Doing",
  in_review: "Checking",
  done: "Done",
  backlog: "Parked",
};
const config = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "A", api_key_env: "DEVD_TEST_KEY", states },
  },
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};

type Role = "engineer" | "tl";

const NEW_TEXT = "new text\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
const OLD_TEXT = "old text\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";

function setup(role: Role) {
  const fake = new FakeTracker([
    { id: "parked", name: "Parked", type: "backlog" },
    { id: "queued", name: "Queued" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Parked", "old title", OLD_TEXT);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const body = join(home, "body.md");
  writeFileSync(body, NEW_TEXT);
  const clock = new FakeClock(5_000);
  fake.put("A-2", "Queued", "other card", "other text");
  const { factory } = fakeFactory({ one: fake });
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: "s1",
    name: `${role}:x`,
    role,
    card_id: null,
    project: "p1",
    machine: "m",
    runtime: "claude",
    handle: "s1",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const seeds: [string, string, string][] = [
    ["w_A-1", "old title", OLD_TEXT],
    ["w_A-2", "other card", "other text"],
  ];
  for (const [card_id, title, description] of seeds) {
    opened.value.saveCardText({
      card_id: card_id,
      connection: "one",
      title,
      description,
      saved_at: 1,
    });
  }
  opened.value.upsertTrackerCard({
    connection: "one",
    linear_id: LinearId.parse("A-2"),
    title: "other card",
    state_id: "queued",
    state_name: "Queued",
    url: "u",
    refreshed_at: 1,
  });
  fake.comments.push({ id: "A-2", body: "earlier note" });
  opened.value.close();
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_TEST_KEY: "sekret",
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "s1",
      },
      cwd: "/nonexistent",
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
    const code = await main(["card", ...argv, "--project", "p1"], deps);
    return { code, out, err };
  }
  /** Every card and comment in the tracker, and the card text saved in the store. */
  function withStore<T>(f: (s: Store) => T): T {
    const store = Store.open(dbPath, clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return f(store.value);
    } finally {
      store.value.close();
    }
  }
  /** The whole card text and tracker card cache in the store, plus the tracker's cards and comments. */
  function snapshot() {
    const db = new Database(dbPath, { readonly: true });
    try {
      return JSON.stringify([
        db.query("SELECT * FROM card_texts ORDER BY card_id, connection").all(),
        db.query("SELECT * FROM tracker_cards ORDER BY connection, linear_id").all(),
        [...fake.cards.entries()],
        fake.comments,
      ]);
    } finally {
      db.close();
    }
  }
  const stored = () => withStore((s) => s.listTrackerCards());
  const saved = () => withStore((s) => s.getCardText("w_A-1", "one"));
  return { fake, cli, body, snapshot, saved, stored };
}

const writes = (t: ReturnType<typeof setup>) => ({
  edit: ["edit", "A-1", "--body-file", t.body, "--title", "new title"],
  create: ["create", "made one", "--body-file", t.body, "--type", "bug", "--priority", "high"],
  comment: ["comment", "A-1", "a note"],
  move: ["move", "A-1", "ready"],
});

const WRITERS: readonly Role[] = ["tl"];

async function expectCreateCommentMove(
  t: ReturnType<typeof setup>,
  create: readonly string[],
  comment: readonly string[],
  move: readonly string[],
) {
  expect((await t.cli(create)).code).toBe(0);
  expect(t.stored().some((c) => c.title === "made one")).toBe(true);
  expect((await t.cli(comment)).code).toBe(0);
  expect(t.fake.comments).toContainEqual({ id: "A-1", body: "a note" });
  expect((await t.cli(move)).code).toBe(0);
  expect(t.stored().find((c) => c.linear_id === "A-1")?.state_name).toBe("Queued");
  expect(t.fake.cards.get("A-1")?.state.name).toBe("Queued");
}

describe("card writes by role", () => {
  for (const role of WRITERS) {
    test(`a ${role} session edits, creates, comments and moves`, async () => {
      const t = setup(role);
      const { edit, create, comment, move } = writes(t);
      expect((await t.cli(edit)).code).toBe(0);
      expect(t.saved()).toMatchObject({ title: "new title", description: NEW_TEXT });
      await expectCreateCommentMove(t, create, comment, move);
    });
  }

  test("an engineer session is refused card edit, then still creates, comments and moves", async () => {
    const t = setup("engineer");
    const before = t.snapshot();
    const res = await t.cli(writes(t).edit);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("an engineer session may not edit a card");
    expect(t.snapshot()).toBe(before);
    const { create, comment, move } = writes(t);
    await expectCreateCommentMove(t, create, comment, move);
  });
});
