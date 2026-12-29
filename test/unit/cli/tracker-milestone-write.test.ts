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

const P = "aaaaaaaa-2222-3333-4444-555555555555";
const Q = "bbbbbbbb-2222-3333-4444-555555555555";
const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const ms = (id: string, name: string, sortOrder: number) => ({ id, name, sortOrder });

type Session = { role: "tl" | "engineer"; project: string };

function setup(opts: { key?: boolean; session?: Session } = {}) {
  const fake = new FakeTracker([{ id: "todo", name: "Todo" }]);
  fake.projectMilestones.set(P, [ms("pa", "A", 1), ms("pb", "B", 2)]);
  fake.projectMilestones.set(Q, [ms("qa", "A", 1), ms("qc", "C", 5)]);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        one: { kind: "linear", workspace: "w", team: "A", api_key_env: "DEVD_TEST_KEY", states },
      },
      projects: {
        p: {
          repo: "/r/o/one",
          connection: "one",
          ...(opts.key === false ? {} : { tracker_project: P }),
        },
      },
    }),
  );
  const env: Record<string, string> = { HOME: home, DEVD_TEST_KEY: "secret-key" };
  if (opts.session !== undefined) {
    const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!store.ok) throw new Error("store");
    store.value.insertSession({
      session_id: "s1",
      name: "s1",
      role: opts.session.role,
      card_id: null,
      project: opts.session.project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 1,
    });
    store.value.close();
    env.DEVD_SESSION_ID = "s1";
  }
  const { factory } = fakeFactory({ one: fake });
  async function cli(argv: readonly string[], inferred = false) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env,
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
    const code = await main(
      ["tracker", "milestone", ...argv, ...(inferred ? [] : ["--project", "p"])],
      deps,
    );
    return { code, out, err };
  }
  const writes = () =>
    fake.calls.filter((c) => c.op === "createMilestone" || c.op === "updateMilestone");
  const names = (project: string) =>
    [...(fake.projectMilestones.get(project) ?? [])]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((m) => m.name);
  return { fake, cli, writes, names };
}

type Write = ReturnType<typeof setup>["writes"] extends () => infer W ? W : never;

/** Runs `args` on a fresh fake: exit 0, the returned line, exactly these writes, Q untouched. */
async function succeeds(
  args: string[],
  out: string,
  writes: Write,
  prepare?: (t: ReturnType<typeof setup>) => void,
  session?: Session,
) {
  const t = setup(session === undefined ? {} : { session });
  prepare?.(t);
  const r = await t.cli(args);
  expect(r).toMatchObject({ code: 0, out, err: "" });
  expect(t.writes()).toEqual(writes);
  expect(t.fake.projectMilestones.get(Q)).toEqual([ms("qa", "A", 1), ms("qc", "C", 5)]);
  return t;
}

const created = (name: string, sortOrder: number): Write => [
  { op: "createMilestone", projectId: P, name, sortOrder },
];
const updated = (milestoneId: string, change: { name?: string; sortOrder?: number }): Write => [
  { op: "updateMilestone", milestoneId, change },
];

describe("milestone create", () => {
  test("a TL writes to the inferred project", async () => {
    const t = setup({ session: { role: "tl", project: "p" } });
    const result = await t.cli(["create", "N"], true);
    expect(result.code).toBe(0);
    expect(t.writes()).toEqual(created("N", 3));
  });

  test("places the new milestone by the flag", async () => {
    await succeeds(["create", "N", "--after", "A"], "1.5  N\n", created("N", 1.5));
    await succeeds(["create", "D"], "3  D\n", created("D", 3));
    await succeeds(["create", "E", "--first"], "0  E\n", created("E", 0));
  });

  test("an empty project and an existing name", async () => {
    await succeeds(["create", "F"], "1  F\n", created("F", 1), (t) =>
      t.fake.projectMilestones.set(P, []),
    );
    await succeeds(["create", "G", "--first"], "1  G\n", created("G", 1), (t) =>
      t.fake.projectMilestones.set(P, []),
    );
    const u = setup();
    expect((await u.cli(["create", "A"])).code).toBe(1);
    expect(u.writes()).toEqual([]);
  });
});

describe("milestone rename and move", () => {
  test("rename changes only the name", async () => {
    await succeeds(["rename", "A", "Z"], "1  Z\n", updated("pa", { name: "Z" }));
    for (const args of [
      ["rename", "A", "B"],
      ["rename", "C", "Y"],
    ]) {
      const u = setup();
      const r = await u.cli(args);
      expect(r.code).toBe(1);
      expect(u.writes()).toEqual([]);
      if (args[1] === "C") expect(r.err).toMatch(/available: A, B/);
    }
  });

  test("move changes only the order", async () => {
    await succeeds(["move", "B", "--first"], "0  B\n", updated("pb", { sortOrder: 0 }));
    const u = await succeeds(
      ["move", "C", "--after", "A"],
      "1.5  C\n",
      updated("pc", { sortOrder: 1.5 }),
      (t) =>
        t.fake.projectMilestones.set(P, [ms("pa", "A", 1), ms("pb", "B", 2), ms("pc", "C", 3)]),
    );
    expect(u.names(P)).toEqual(["A", "C", "B"]);
  });

  test("a wrong call is exit 2 with no call", async () => {
    for (const args of [
      ["move", "A", "--after", "A"],
      ["move", "A"],
      ["move", "A", "--first", "--after", "B"],
    ]) {
      const t = setup();
      expect((await t.cli(args)).code).toBe(2);
      expect(t.fake.calls).toEqual([]);
    }
  });
});

describe("names, keys and who writes", () => {
  test("a name shared by two milestones is refused with both ids", async () => {
    for (const args of [
      ["rename", "A", "Z"],
      ["move", "A", "--first"],
      ["create", "N", "--after", "A"],
    ]) {
      const t = setup();
      t.fake.projectMilestones.set(P, [ms("pa1", "A", 1), ms("pa2", "A", 2)]);
      const r = await t.cli(args);
      expect(r.code).toBe(1);
      expect(r.err).toContain("pa1");
      expect(r.err).toContain("pa2");
      expect(t.writes()).toEqual([]);
    }
  });

  test("no tracker_project, or --tracker-project, is exit 2", async () => {
    const t = setup({ key: false });
    for (const args of [
      ["create", "N"],
      ["rename", "A", "Z"],
      ["move", "A", "--first"],
    ]) {
      const r = await t.cli(args);
      expect(r.code).toBe(2);
      expect(r.err).toContain("tracker_project");
    }
    const u = setup();
    for (const args of [
      ["create", "N"],
      ["rename", "A", "Z"],
      ["move", "A", "--first"],
    ]) {
      expect((await u.cli([...args, "--tracker-project", Q])).code).toBe(2);
    }
    expect(t.fake.calls.concat(u.fake.calls)).toEqual([]);
  });

  test("an engineer or another project's TL is refused; the project's TL writes", async () => {
    const refused: Session[] = [
      { role: "engineer", project: "p" },
      { role: "tl", project: "q" },
    ];
    for (const session of refused) {
      const t = setup({ session });
      for (const args of [
        ["create", "N"],
        ["rename", "A", "Z"],
        ["move", "A", "--first"],
      ]) {
        expect((await t.cli(args)).code).toBe(1);
      }
      expect(t.fake.calls).toEqual([]);
    }
    const own: Session = { role: "tl", project: "p" };
    await succeeds(["create", "N", "--after", "A"], "1.5  N\n", created("N", 1.5), undefined, own);
    await succeeds(["rename", "A", "Z"], "1  Z\n", updated("pa", { name: "Z" }), undefined, own);
    await succeeds(
      ["move", "B", "--first"],
      "0  B\n",
      updated("pb", { sortOrder: 0 }),
      undefined,
      own,
    );
  });

  test("a failed write exits 1 with the error and no success line", async () => {
    for (const args of [
      ["create", "N"],
      ["rename", "A", "Z"],
      ["move", "B", "--first"],
    ]) {
      const t = setup();
      t.fake.failOps.add(args[0] === "create" ? "createMilestone" : "updateMilestone");
      const r = await t.cli(args);
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain("the fake tracker is down");
    }
  });
});
