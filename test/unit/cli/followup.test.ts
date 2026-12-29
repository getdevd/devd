import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const config = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states },
    two: { kind: "linear", workspace: "w2", team: "A", api_key_env: "K2", states },
  },
  projects: {
    p1: { repo: "/r/o/one", connection: "one" },
    p2: { repo: "/r/o/two", connection: "two" },
  },
};

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const { factory } = fakeFactory({ one: new FakeTracker([]), two: new FakeTracker([]) });
  const dbPath = join(home, ".devd", "devd.db");
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, K1: "k1", K2: "k2", ...env },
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
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function rows() {
    const db = new Database(dbPath, { readonly: true });
    try {
      const table = db.query("SELECT 1 FROM sqlite_master WHERE name = 'followups'").get();
      return table === null ? [] : db.query("SELECT * FROM followups ORDER BY id").all();
    } finally {
      db.close();
    }
  }
  return { cli, rows, dbPath };
}

describe("devd followup", () => {
  test("an engineer's project selects its followup connection", async () => {
    const t = setup();
    const store = Store.open(t.dbPath, new FakeClock(1000));
    if (!store.ok) throw new Error(store.error.kind);
    store.value.insertSession({
      session_id: "s",
      name: "engineer:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p2",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 1,
    });
    store.value.close();
    const result = await t.cli(["followup", "add", "--card", "A-1", "later"], {
      DEVD_SESSION_ID: "s",
    });
    expect(result.code).toBe(0);
    expect(t.rows()[0]).toMatchObject({ card_id: "A-1", connection: "two", text: "later" });
  });

  test("add, list, filters, json, drop through the router", async () => {
    const t = setup();
    const add1 = await t.cli(["followup", "add", "--card", "A-1", "clean up", "--project", "p1"]);
    expect(add1).toMatchObject({ code: 0, out: "1\n" });
    expect(t.rows()[0]).toMatchObject({
      id: 1,
      card_id: "A-1",
      connection: "one",
      text: "clean up",
    });
    expect(
      (await t.cli(["followup", "add", "--card", "A-2", "later", "--project", "p1"])).out,
    ).toBe("2\n");
    expect(
      (await t.cli(["followup", "add", "--card", "A-1", "other", "--project", "p2"])).out,
    ).toBe("3\n");

    expect((await t.cli(["followup", "list", "--project", "p1"])).out).toBe(
      "1  open  A-1  clean up\n2  open  A-2  later\n",
    );
    expect((await t.cli(["followup", "list", "--card", "A-2", "--project", "p1"])).out).toBe(
      "2  open  A-2  later\n",
    );

    expect((await t.cli(["followup", "drop", "3", "--reason", "x", "--project", "p1"])).code).toBe(
      1,
    );
    expect(t.rows()[2]).toMatchObject({ status: "open", drop_reason: null });

    const drop = await t.cli([
      "followup",
      "drop",
      "1",
      "--reason",
      "done elsewhere",
      "--project",
      "p1",
    ]);
    expect(drop.code).toBe(0);
    expect((await t.cli(["followup", "list", "--open", "--project", "p1"])).out).toBe(
      "2  open  A-2  later\n",
    );
    const again = await t.cli(["followup", "drop", "1", "--reason", "y", "--project", "p1"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("dropped");

    const json = await t.cli(["followup", "list", "--json", "--project", "p1"]);
    expect(JSON.parse(json.out)).toEqual([
      {
        id: 1,
        card_id: "A-1",
        connection: "one",
        text: "clean up",
        status: "dropped",
        filed_card: null,
        drop_reason: "done elsewhere",
        added_at: 1_000,
        closed_at: 1_000,
        claim_token: null,
        filing_started_at: null,
      },
      {
        id: 2,
        card_id: "A-2",
        connection: "one",
        text: "later",
        status: "open",
        filed_card: null,
        drop_reason: null,
        added_at: 1_000,
        closed_at: null,
        claim_token: null,
        filing_started_at: null,
      },
    ]);
  });

  test("a filed row is refused by drop naming filed, and is unchanged", async () => {
    const t = setup();
    expect((await t.cli(["followup", "add", "--card", "A-1", "x", "--project", "p1"])).code).toBe(
      0,
    );
    const db = new Database(t.dbPath);
    db.run("UPDATE followups SET status = 'filed', filed_card = 'A-9' WHERE id = 1");
    db.close();
    const before = t.rows();
    const res = await t.cli(["followup", "drop", "1", "--reason", "r", "--project", "p1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("filed");
    expect(t.rows()).toEqual(before);
  });

  test("usage errors store and change nothing", async () => {
    const t = setup();
    expect((await t.cli(["followup", "add", "--card", "A-1", "x", "--project", "p1"])).code).toBe(
      0,
    );
    const before = t.rows();
    expect(before).toHaveLength(1);
    for (const argv of [
      ["followup", "drop", "1", "--project", "p1"],
      ["followup", "drop", "1", "--reason", "", "--project", "p1"],
      ["followup", "add", "--card", "A-1", "--project", "p1"],
      ["followup", "add", "--card", "nope", "x", "--project", "p1"],
      ["followup", "add", "--card", "A-1", "x", "--bogus", "--project", "p1"],
    ])
      expect((await t.cli(argv)).code).toBe(2);
    expect(t.rows()).toEqual(before);
  });
});
