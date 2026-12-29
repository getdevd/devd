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

const M2 = "M2 Unattended loop";
const ENG = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000e2";
const EM = "00000000-0000-4000-8000-0000000000e3";
const GROOMER = "00000000-0000-4000-8000-0000000000e5";
const GONE = "00000000-0000-4000-8000-0000000000e4";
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
  projects: { p1: { repo: "/r/o/one", connection: "one" } },
};

/** A tracker with one card, a store with one session per role, and a `set-milestone` runner. */
function setup() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  fake.milestoneNames = [M2];
  fake.put("A-2", "Todo", "in none");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  const sessions: [string, "engineer" | "tl" | "em" | "groomer"][] = [
    [ENG, "engineer"],
    [TL, "tl"],
    [EM, "em"],
    [GROOMER, "groomer"],
  ];
  for (const [id, role] of sessions)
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
  store.value.close();
  const { factory } = fakeFactory({ one: fake });
  async function run(args: string[], env: Record<string, string>) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_TEST_KEY: "k", ...env },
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
    const code = await main(args, deps);
    return { code, out, err };
  }
  function setMilestone(env: Record<string, string>) {
    return run(["card", "set-milestone", "A-2", M2, "--project", "p1"], env);
  }
  function editTitle(env: Record<string, string>) {
    const body = join(home, "body.md");
    writeFileSync(body, "New body.");
    return run(
      ["card", "edit", "A-2", "--body-file", body, "--title", "New title", "--project", "p1"],
      env,
    );
  }
  /** Every stored session row, as text, to compare before and after a call. */
  function snapshot(): string {
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    const rows = [ENG, TL, EM, GROOMER, GONE].map((id) => opened.value.getSession(id));
    opened.value.close();
    return JSON.stringify(rows);
  }
  return { fake, setMilestone, editTitle, snapshot };
}

describe("devd card writes by role rank", () => {
  test("the owner, an EM and a TL session change the card", async () => {
    for (const env of [
      {},
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: TL },
    ]) {
      const t = setup();
      const r = await t.setMilestone(env);
      expect(r.code).toBe(0);
      expect(t.fake.cards.get("A-2")?.milestone).toBe(M2);
    }
  });

  test("an Engineer session is refused with its error and the card is unchanged", async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await t.setMilestone({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: ENG });
    expect(t.snapshot()).toBe(before);
    expect(r.code).toBe(1);
    expect(r.err).toBe(`devd card: an engineer session may not set a milestone (${ENG})\n`);
    expect(t.fake.cards.get("A-2")?.milestone ?? null).toBeNull();
    expect(t.fake.calls).toHaveLength(0);
  });

  test("a session with no stored role is refused and the card is unchanged", async () => {
    const t = setup();
    const before = t.snapshot();
    const r = await t.setMilestone({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: GONE });
    expect(t.snapshot()).toBe(before);
    expect(r.code).toBe(1);
    expect(r.err).toBe(`devd card: DEVD_SESSION_ID ${GONE} is not a known session\n`);
    expect(t.fake.cards.get("A-2")?.milestone ?? null).toBeNull();
    expect(t.fake.calls).toHaveLength(0);
  });

  test("the owner, an EM and a TL session retitle the card", async () => {
    for (const env of [
      {},
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: TL },
    ]) {
      const t = setup();
      const r = await t.editTitle(env);
      expect(r.code).toBe(0);
      expect(t.fake.cards.get("A-2")?.title).toBe("New title");
    }
  });

  test("an Engineer, a session with a retired role and an unknown session id cannot retitle the card", async () => {
    const cases: [string, string][] = [
      [ENG, `devd card: an engineer session may not edit a card (${ENG})\n`],
      [GROOMER, `devd card: an engineer session may not edit a card (${GROOMER})\n`],
      [GONE, `devd card: DEVD_SESSION_ID ${GONE} is not a known session\n`],
    ];
    for (const [id, message] of cases) {
      const t = setup();
      const before = t.snapshot();
      const r = await t.editTitle({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });
      expect(t.snapshot()).toBe(before);
      expect(r.code).toBe(1);
      expect(r.err).toBe(message);
      expect(t.fake.cards.get("A-2")?.title).toBe("in none");
      expect(t.fake.calls).toHaveLength(0);
    }
  });
});
