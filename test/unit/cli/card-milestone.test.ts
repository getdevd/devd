import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const M2 = "M2 Unattended loop";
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

function setup() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  fake.milestoneNames = [M2, "M2", "M20 Later", "Backlog M2"];
  fake.put("A-1", "Todo", "in M2 loop", "", { milestone: M2 });
  fake.put("A-2", "Todo", "in none");
  fake.put("A-3", "Todo", "in M2", "", { milestone: "M2" });
  fake.put("A-4", "Todo", "in M20", "", { milestone: "M20 Later" });
  fake.put("A-5", "Todo", "in Backlog M2", "", { milestone: "Backlog M2" });
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const { factory } = fakeFactory({ one: fake });
  const dbPath = join(home, ".devd", "devd.db");
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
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
    const code = await main(["card", ...argv, "--project", "p1"], deps);
    return { code, out, err };
  }
  function session(id: string, role: "engineer" | "tl" | "em") {
    const store = Store.open(dbPath, new FakeClock());
    if (!store.ok) throw new Error(store.error.kind);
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
  }
  return { fake, cli, session };
}

const Rows = z.array(z.object({ id: z.string(), milestone: z.string().nullable() }));
const ids = (out: string) => Rows.parse(JSON.parse(out)).map((c) => c.id);
const sets = (f: FakeTracker) => f.calls.filter((c) => c.op === "setMilestone");

describe("devd card milestone", () => {
  test("show prints the milestone, or none; json carries it", async () => {
    const t = setup();
    expect((await t.cli(["show", "A-1"])).out).toContain(`milestone: ${M2}`);
    expect((await t.cli(["show", "A-2"])).out).toContain("milestone: none");
    expect(JSON.parse((await t.cli(["show", "A-1", "--json"])).out).milestone).toBe(M2);
    expect(JSON.parse((await t.cli(["show", "A-2", "--json"])).out).milestone).toBeNull();
    const list = Rows.parse(JSON.parse((await t.cli(["list", "--json"])).out));
    expect(list.find((c) => c.id === "A-1")?.milestone).toBe(M2);
    expect(list.find((c) => c.id === "A-2")?.milestone).toBeNull();
  });

  test("list --milestone M2 keeps M2 and M2 <rest> only", async () => {
    const t = setup();
    const res = await t.cli(["list", "--milestone", "M2", "--json"]);
    expect(res.code).toBe(0);
    expect(ids(res.out).sort()).toEqual(["A-1", "A-3"]);
  });

  test("list --milestone matches a name that starts with the text and a dot", async () => {
    const t = setup();
    const M3 = "M3. The EM runs the TLs";
    t.fake.put("A-6", "Todo", "in M3", "", { milestone: M3 });
    t.fake.put("A-7", "Todo", "in M30", "", { milestone: "M30. Later" });
    t.fake.put("A-8", "Todo", "in Backlog M3", "", { milestone: "Backlog M3" });
    for (const text of ["M3", M3, "M3."]) {
      const res = await t.cli(["list", "--milestone", text, "--json"]);
      expect(res.code).toBe(0);
      expect(ids(res.out)).toEqual(["A-6"]);
    }
  });

  test("an unknown name exits 1, lists the names and changes nothing", async () => {
    const t = setup();
    await t.cli(["show", "A-2"]);
    const res = await t.cli(["set-milestone", "A-2", "Nope"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain(M2);
    expect(t.fake.cards.get("A-2")?.milestone).toBeNull();
  });

  test("set, then show and list see it; --clear removes it", async () => {
    const t = setup();
    await t.cli(["show", "A-2"]);
    const set = await t.cli(["set-milestone", "A-2", M2]);
    expect(set.code).toBe(0);
    expect(set.out).toBe(`A-2 milestone: ${M2}\n`);
    expect(JSON.parse((await t.cli(["show", "A-2", "--json"])).out).milestone).toBe(M2);
    expect(ids((await t.cli(["list", "--milestone", "M2", "--json"])).out)).toContain("A-2");
    const json = await t.cli(["set-milestone", "A-2", "--clear", "--json"]);
    expect(JSON.parse(json.out)).toEqual({ id: "A-2", milestone: null });
    expect((await t.cli(["show", "A-2", "--json"])).out).toContain('"milestone":null');
    expect((await t.cli(["set-milestone", "A-1", "--clear"])).out).toBe("A-1 milestone: none\n");
  });

  test("neither a name nor --clear, and both, exit 1 and change nothing", async () => {
    const t = setup();
    expect((await t.cli(["set-milestone", "A-2"])).code).toBe(1);
    expect((await t.cli(["set-milestone", "A-2", M2, "--clear"])).code).toBe(1);
    expect(sets(t.fake)).toHaveLength(0);
    expect(t.fake.calls).toHaveLength(0);
  });

  test("an engineer session is refused before any request", async () => {
    const t = setup();
    t.session("00000000-0000-4000-8000-000000000001", "engineer");
    const env = {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "00000000-0000-4000-8000-000000000001",
    };
    expect((await t.cli(["set-milestone", "A-2", M2], env)).code).toBe(1);
    expect((await t.cli(["set-milestone", "A-2", "--clear"], env)).code).toBe(1);
    expect(t.fake.calls).toHaveLength(0);
  });

  test("a tl, an em and no session may set it", async () => {
    const t = setup();
    t.session("00000000-0000-4000-8000-000000000002", "tl");
    t.session("00000000-0000-4000-8000-000000000003", "em");
    for (const env of [
      {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "00000000-0000-4000-8000-000000000002",
      },
      {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "00000000-0000-4000-8000-000000000003",
      },
      {},
    ]) {
      expect((await t.cli(["set-milestone", "A-2", M2], env)).code).toBe(0);
    }
  });
});
