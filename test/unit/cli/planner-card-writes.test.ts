/** A stored planner session files and edits a card through the poll env key; an Engineer cannot. */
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

const PLANNER = "00000000-0000-4000-8000-0000000000a1";
const ENG = "00000000-0000-4000-8000-0000000000a2";
const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "DEVD_TEST_KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/o/one", connection: "one", teams: ["A", "FAKE"] } },
};

function setup() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  // The key is in the poll env file only: no process environment holds it.
  writeFileSync(join(home, ".devd", "poll.env"), "DEVD_TEST_KEY=k\n");
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  const rows: [string, "planner" | "engineer"][] = [
    [PLANNER, "planner"],
    [ENG, "engineer"],
  ];
  // A store that does not know the role refuses the row; the tests assert on `stored`.
  const stored: Record<string, boolean> = {};
  for (const [id, role] of rows) {
    try {
      store.value.insertSession({
        session_id: id,
        name: `${role}:x`,
        role,
        card_id: null,
        project: "p1",
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      });
      stored[role] = true;
    } catch {
      stored[role] = false;
    }
  }
  store.value.close();
  const { factory } = fakeFactory({ one: fake });
  async function run(args: string[], session: string, role: string) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: {
        HOME: home,
        DEVD_SESSION_ID: session,
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_ROLE: role,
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
    return { code: await main(args, deps), out, err };
  }
  const body = (text: string) => {
    const file = join(home, `body-${text.length}.md`);
    writeFileSync(file, text);
    return file;
  };
  return { fake, run, body, stored };
}

describe("devd card writes by a planner session", () => {
  test("a planner creates a card and edits it; the tracker holds the edited text", async () => {
    const t = setup();
    expect(t.stored.planner).toBe(true);
    const created = await t.run(
      [
        "card",
        "create",
        "Planned",
        "--body-file",
        t.body("First."),
        "--type",
        "feature",
        "--priority",
        "medium",
        "--project",
        "p1",
      ],
      PLANNER,
      "planner",
    );
    expect(created.err).toBe("");
    expect(created.code).toBe(0);
    const id = created.out.match(/[A-Z]+-\d+/)?.[0] ?? "";
    expect(id).not.toBe("");
    const edited = await t.run(
      ["card", "edit", id, "--body-file", t.body("Second text."), "--project", "p1"],
      PLANNER,
      "planner",
    );
    expect(edited.err).toBe("");
    expect(edited.code).toBe(0);
    expect(t.fake.descriptions.get(id)).toContain("Second text.");
  });

  test("an Engineer session cannot create a card, and the tracker records no create", async () => {
    const t = setup();
    expect(t.stored).toEqual({ planner: true, engineer: true });
    const r = await t.run(
      [
        "card",
        "create",
        "Nope",
        "--body-file",
        t.body("x"),
        "--type",
        "feature",
        "--priority",
        "medium",
        "--project",
        "p1",
      ],
      ENG,
      "engineer",
    );
    expect(t.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(0);
    expect(r.code).not.toBe(0);
    expect(t.fake.cards.size).toBe(0);
  });
});
