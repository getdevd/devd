import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  opened.value.addGapResource("", "decision", "r");
  const store = opened.value;
  const roles = [{ role: "em" }, { role: "tl" }, { role: "engineer" }] satisfies {
    role: "em" | "tl" | "engineer";
  }[];
  for (const { role } of roles) {
    store.insertSession({
      session_id: role,
      name: role,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: role,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
    });
  }
  store.close();
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const run = async (argv: string[], as?: string) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        ...(as === undefined ? {} : { DEVD_SESSION_ID: as, DEVD_SESSION_SECRET: "s" }),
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
    return { code: await main(argv, deps), out, err };
  };
  const withStore = (f: (s: Store) => void) => {
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error("store");
    try {
      f(o.value);
    } finally {
      o.value.close();
    }
  };
  return { run, withStore };
}

describe("devd owner-need close", () => {
  test("a need of a Done or Canceled card leaves the list with the reason", async () => {
    const t = setup();
    for (const c of ["A-1", "A-2", "A-3"])
      await t.run(["owner-need", "add", c, `need ${c}`, "--kind", "decision", "--resource", "r"]);
    t.withStore((s) => {
      const states: [string, string][] = [
        ["A-1", "Done"],
        ["A-2", "Canceled"],
        ["A-3", "In Progress"],
      ];
      for (const [id, st] of states)
        s.upsertTrackerCard({
          connection: "c",
          linear_id: LinearId.parse(id),
          title: "t",
          state_id: "s",
          state_name: st,
          url: "u",
          refreshed_at: 1,
        });
    });
    const list = await t.run(["owner-need", "list", "--all"]);
    expect(list.out).toContain("A-3");
    expect(list.out).not.toContain("A-1");
    expect(list.out).not.toContain("A-2");
    t.withStore((s) => {
      const closed = s.eventsOfKind("owner_need.closed");
      expect(closed.map((e) => e.data.reason)).toEqual(["card closed", "card closed"]);
    });
  });

  test("a card id open on another connection keeps its need", async () => {
    const t = setup();
    await t.run(["owner-need", "add", "A-1", "x", "--kind", "decision", "--resource", "r"]);
    t.withStore((s) => {
      const rows: [string, string][] = [
        ["c1", "Done"],
        ["c2", "In Progress"],
      ];
      for (const [c, st] of rows)
        s.upsertTrackerCard({
          connection: c,
          linear_id: LinearId.parse("A-1"),
          title: "t",
          state_id: "s",
          state_name: st,
          url: "u",
          refreshed_at: 1,
        });
    });
    expect((await t.run(["owner-need", "list", "--all"])).out).toContain("A-1");
  });

  test("the EM closes a need with a stored reason; a TL and an Engineer are refused", async () => {
    const t = setup();
    for (const c of ["A-1", "A-2"])
      await t.run(["owner-need", "add", c, `need ${c}`, "--kind", "decision", "--resource", "r"]);
    for (const who of ["tl", "engineer"]) {
      const r = await t.run(["owner-need", "close", "1", "--reason", "moot"], who);
      expect(r.code).not.toBe(0);
    }
    expect((await t.run(["owner-need", "list", "--all"])).out).toContain("A-1");
    expect((await t.run(["owner-need", "close", "1", "--reason", "moot"], "em")).code).toBe(0);
    const list = await t.run(["owner-need", "list", "--all"]);
    expect(list.out).not.toContain("A-1");
    expect(list.out).toContain("A-2");
    t.withStore((s) => {
      const [e] = s.eventsOfKind("owner_need.closed");
      expect(e?.data.reason).toBe("moot");
    });
  });

  test("met stays owner-only for a need of an open card", async () => {
    const t = setup();
    await t.run(["owner-need", "add", "A-1", "x", "--kind", "decision", "--resource", "r"]);
    expect((await t.run(["owner-need", "met", "1"], "em")).code).not.toBe(0);
    expect((await t.run(["owner-need", "list", "--all"])).out).toContain("A-1");
    expect((await t.run(["owner-need", "met", "1"])).code).toBe(0);
  });
});
